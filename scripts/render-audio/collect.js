#!/usr/bin/env node
// Builds the clip list for every `available` pack: vocabulary and sentence targets (normal + slow)
// and every distinct target-language word the child can see (normal). Run directly to print a summary.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateContent, formatErrors } from '../../server/src/content/validate.js';
import { parseSpellingBank } from '../../server/src/spelling/bank.js';
import { clipPacks, clipsForCards, clipsForPacks, readAudioOverrides, readPronunciations } from '../../server/src/audio/clips.js';

export { clipsForPacks };

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Locales a spelling bank may use (full BCP-47-style tags). A card's audio track is its two-letter primary subtag. */
export const SPELLING_LOCALES = ['de-AT'];

export function readVoices(contentDir = path.join(ROOT, 'content')) {
  return JSON.parse(fs.readFileSync(path.join(contentDir, 'voices.json'), 'utf8'));
}

/** The cards of every content/spelling/*.csv bank; an absent spelling directory means there is no bank yet. */
export function readSpellingCards(contentDir = path.join(ROOT, 'content'), supportedLocales = SPELLING_LOCALES) {
  const dir = path.join(contentDir, 'spelling');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  const cards = [];
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.csv')).sort()) {
    const file = path.join(dir, name);
    const { ok, rows, errors } = parseSpellingBank(fs.readFileSync(file, 'utf8'), supportedLocales);
    if (!ok) {
      throw new Error(`spelling bank ${name} is invalid:\n${errors.map((e) => `line ${e.line}: ${e.field}: ${e.reason}`).join('\n')}`);
    }
    cards.push(...rows);
  }
  return cards;
}

/**
 * Validate content and return the clip list for every available pack and spelling card. `lexicon`: another compiled
 * lexicon's `tracks` (a candidate heard before release); default content/pronunciations.json. `spellingLocales`: the
 * bank's allowed locale tags (default SPELLING_LOCALES).
 */
export function collectClips({
  contentDir = path.join(ROOT, 'content'), voices = readVoices(contentDir), lexicon = undefined,
  spellingLocales = SPELLING_LOCALES,
} = {}) {
  const { errors, packs } = validateContent({ packsDir: path.join(contentDir, 'packs') });
  if (errors.length) throw new Error(`content is invalid; fix it first:\n${formatErrors(errors)}`);
  const overrides = readAudioOverrides(contentDir);
  const lex = lexicon === undefined ? readPronunciations(contentDir) : lexicon;
  const packClips = clipsForPacks(clipPacks(packs), voices, overrides, lex);
  const cardClips = clipsForCards(readSpellingCards(contentDir, spellingLocales), voices, overrides, lex);
  return [...packClips, ...cardClips].sort((a, b) => a.file.localeCompare(b.file));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const clips = collectClips();
  const by = (k) => clips.reduce((m, c) => ({ ...m, [c[k]]: (m[c[k]] || 0) + 1 }), {});
  console.log(`${clips.length} clips`, 'by track:', by('track'), 'by speed:', by('speed'));
  if (process.argv.includes('--list')) for (const c of clips) console.log(`${c.file}  ${c.speed.padEnd(6)} ${c.text}`);
}
