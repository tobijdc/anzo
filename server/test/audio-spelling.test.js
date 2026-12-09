import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  clipFile, clipPacks, clipsForCards, clipsForPacks, readAudioOverrides, readPronunciations,
} from '../src/audio/clips.js';
import { validateContent } from '../src/content/validate.js';
import { parseSpellingBank } from '../src/spelling/bank.js';
import { collectClips, readSpellingCards, readVoices, SPELLING_LOCALES } from '../../scripts/render-audio/collect.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CONTENT = path.join(ROOT, 'content');
const read = (name) => fs.readFileSync(new URL(`fixtures/spelling/${name}`, import.meta.url), 'utf8');

const DE = {
  voice: 'de_DE-test-medium',
  speaker: null,
  lengthScale: 1.1,
  slowLengthScale: 1.6,
  carrier: { text: 'Das Wort:', kinds: ['word', 'short'] },
};
const cfg = (lengthScale) => ({ voice: DE.voice, speaker: null, lengthScale });

const tmpDirs = [];
afterAll(() => { for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true }); });

/** A content directory like the real one, optionally with a content/spelling bank; the packs and JSON files are linked. */
function contentFixture(spellingCsv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-audio-spelling-'));
  tmpDirs.push(dir);
  fs.symlinkSync(path.join(CONTENT, 'packs'), path.join(dir, 'packs'), 'dir');
  for (const name of ['voices.json', 'audio-overrides.json', 'pronunciations.json']) {
    fs.symlinkSync(path.join(CONTENT, name), path.join(dir, name));
  }
  if (spellingCsv !== undefined) {
    fs.mkdirSync(path.join(dir, 'spelling'));
    fs.writeFileSync(path.join(dir, 'spelling', 'bank.csv'), spellingCsv);
  }
  return dir;
}

describe('clipsForCards and the spelling bank in the render pipeline', () => {
  const rows = parseSpellingBank(read('audio-bank.csv'), SPELLING_LOCALES).rows;

  it('leaves the collected clip list byte-identical when there is no content/spelling directory', () => {
    const contentDir = contentFixture();
    const voices = readVoices(contentDir);
    const { errors, packs } = validateContent({ packsDir: path.join(contentDir, 'packs') });
    expect(errors).toEqual([]);
    const withoutBank = clipsForPacks(clipPacks(packs), voices, readAudioOverrides(contentDir), readPronunciations(contentDir));
    expect(JSON.stringify(collectClips({ contentDir }))).toBe(JSON.stringify(withoutBank));
  });

  it('no longer renders a spelling bank into the course audio root, while readSpellingCards still reads it', () => {
    const contentDir = contentFixture(read('audio-bank.csv'));
    const voices = { ...readVoices(contentDir), de: DE };
    const clips = collectClips({ contentDir, voices });
    // the bank adds no course clip at all: its audio belongs to the bank's own immutable store, under sealed names
    expect(clips).toEqual(collectClips({ contentDir: contentFixture(), voices }));
    // the importer still reads the bank here; clipsForCards still names every card clip (word and example, normal and slow)
    expect(readSpellingCards(contentDir)).toEqual(rows);
    const expected = clipsForCards(rows, voices, readAudioOverrides(contentDir), readPronunciations(contentDir));
    for (const row of rows) {
      expect(expected.filter((c) => c.text === row.word).map((c) => c.speed).sort()).toEqual(['normal', 'slow']);
      expect(expected.filter((c) => c.text === row.example_sentence).map((c) => c.speed).sort()).toEqual(['normal', 'slow']);
    }
    expect(expected.every((c) => /^de\/[0-9a-f]{16}\.mp3$/.test(c.file))).toBe(true);
    // the course root would have served exactly these public names; none of them is in the collected list
    for (const clip of expected) expect(clips.some((c) => c.file === clip.file)).toBe(false);
  });

  it('names each card clip by the same content-addressed rule as a pack clip', () => {
    const clips = clipsForCards(rows, { de: DE });
    expect(clips).toHaveLength(rows.length * 4);
    for (const row of rows) {
      const wordNormal = clipFile('de', cfg(DE.lengthScale), row.word, null, { said: row.word, carrier: DE.carrier.text });
      const wordSlow = clipFile('de', cfg(DE.slowLengthScale), row.word, null, { said: row.word, carrier: DE.carrier.text });
      const sentenceNormal = clipFile('de', cfg(DE.lengthScale), row.example_sentence);
      const sentenceSlow = clipFile('de', cfg(DE.slowLengthScale), row.example_sentence);
      expect(clips.find((c) => c.text === row.word && c.speed === 'normal').file).toBe(wordNormal);
      expect(clips.find((c) => c.text === row.word && c.speed === 'slow').file).toBe(wordSlow);
      expect(clips.find((c) => c.text === row.example_sentence && c.speed === 'normal').file).toBe(sentenceNormal);
      expect(clips.find((c) => c.text === row.example_sentence && c.speed === 'slow').file).toBe(sentenceSlow);
    }
  });

  it('applies the carrier to the word clips only, not to the example sentences', () => {
    const clips = clipsForCards(rows, { de: DE });
    for (const row of rows) {
      expect(clips.find((c) => c.text === row.word && c.speed === 'normal').carrier).toBe(DE.carrier.text);
      expect(clips.find((c) => c.text === row.word && c.speed === 'slow').carrier).toBe(DE.carrier.text);
      for (const speed of ['normal', 'slow']) {
        const sentence = clips.find((c) => c.text === row.example_sentence && c.speed === speed);
        expect(sentence.carrier).toBeUndefined();
        expect(sentence.file).not.toBe(clipFile('de', cfg(speed === 'slow' ? DE.slowLengthScale : DE.lengthScale),
          row.example_sentence, null, { carrier: DE.carrier.text }));
      }
    }
  });
});
