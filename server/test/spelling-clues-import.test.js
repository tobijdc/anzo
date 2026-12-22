// Importing a spelling bank together with its reviewed clue sidecar: the CSV stays the only card source, the texts come
// from the JSONL sidecar and only with the review export that released exactly them. A card's clue is text, never audio,
// so it is written with the live card row while the bank revision, the store, the MP3s and the URLs stay exactly as they
// were — a pure clue change renders nothing. Every invalid input stops before audio and before any write.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openMemoryDb } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import { parseSpellingBank } from '../src/spelling/bank.js';
import { parseSpellingClues } from '../src/spelling/clues.js';
import { buildSnapshot } from '../../scripts/spelling/clue-review.js';
import {
  publishSpellingBank, readBankRevision, readLiveCards, spellingStoreDir, SpellingClueError, SpellingReviewError,
} from '../../scripts/spelling/publish.js';
import { filesOnDisk } from '../../scripts/render-audio/render.js';
import {
  checkClueInputs, decodeImportEnvelope, encodeImportEnvelope, IMPORT_ENVELOPE, IMPORT_ENVELOPE_VERSION,
  launchInstalledImport, main, runImport, WORKER_STARTED,
} from '../../scripts/spelling/import.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-clues-import-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const HEADER = 'language,word,example_sentence,category\n';
const LOCALES = ['de-AT'];
const NAMING_KEY = 'a1'.repeat(32);
const VOICES = {
  de: {
    voice: 'de_DE-test-medium', speaker: null, lengthScale: 1.1, slowLengthScale: 1.6,
    carrier: { text: 'Das Wort:', kinds: ['word', 'short'] },
  },
};
const csv = (...rows) => HEADER + rows.map((r) => r.join(',')).join('\n') + (rows.length ? '\n' : '');
const jsonl = (...clues) => `${clues.map((c) => JSON.stringify(c)).join('\n')}\n`;

const BANK = csv(
  ['de-AT', 'Apfel', 'Der Apfel ist rot.', 'Nomen'],
  ['de-AT', 'Birne', 'Die Birne ist süß.', 'Nomen'],
  ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
);
const CLUES = {
  Apfel: 'Eine runde Frucht, rot oder grün.',
  Birne: 'Sie hat eine Schale und einen Stiel.',
  Straße: 'Dort fahren Autos und Fahrräder.',
};
const clueRows = (overrides = {}) => Object.entries({ ...CLUES, ...overrides })
  .map(([word, clue]) => ({ word, clue }));
const CLUE_TEXT = jsonl(...clueRows());

/** A real runRender with a fake synthesizer; `calls` records every synthesis pass. */
function fakeTools() {
  const calls = [];
  return {
    calls,
    synthesizer: {
      async synthesize(jobs) {
        calls.push(jobs.length);
        return jobs.map((job) => {
          fs.writeFileSync(job.out, `wav:${job.text}`);
          return { out: job.out, ok: true, durationMs: 10 * job.text.length };
        });
      },
    },
    encode: async (wav, mp3) => fs.copyFileSync(wav, mp3),
    modelPath: (voice) => `/models/${voice}.onnx`,
  };
}

function setup(name) {
  const db = openMemoryDb();
  seedUsers(db);
  const audioDir = path.join(tmpRoot, name);
  return { db, audioDir, tools: fakeTools() };
}

function importBank(bank, { db, audioDir, tools = fakeTools(), namingKey = NAMING_KEY, ...options }) {
  return runImport({
    csvText: bank, db, audioDir, namingKey, voices: VOICES, supportedLocales: LOCALES,
    synthesizer: tools.synthesizer, encode: tools.encode, modelPath: tools.modelPath,
    log: () => {}, error: () => {}, ...options,
  });
}

function publishDirect(bank, { db, audioDir, tools = fakeTools(), namingKey = NAMING_KEY, ...options }) {
  return publishSpellingBank({
    db, csvText: bank, namingKey, supportedLocales: LOCALES, voices: VOICES, audioDir,
    synthesizer: tools.synthesizer, encode: tools.encode, modelPath: tools.modelPath,
    log: () => {}, ...options,
  });
}

/**
 * The review export the local review page would produce for this bank and these clues, built with the same functions
 * the importer verifies against. `approved`/`flagged`/`digest` can be replaced to model a wrong release.
 */
function reviewFor(bank, cluesText, { approved = null, flagged = [], digest = null, version = 1 } = {}) {
  const rows = parseSpellingBank(bank, LOCALES).rows;
  const clues = parseSpellingClues(cluesText, rows);
  const snapshot = buildSnapshot(rows, clues.cluesByWord, clues.warningsByWord);
  return JSON.stringify({
    version,
    digest: digest ?? snapshot.digest,
    approved: approved ?? snapshot.rows.map((row) => row.rowHash),
    flagged,
  });
}

const count = (db, table, where = '1 = 1', ...args) => db.prepare(`SELECT COUNT(*) FROM ${table} WHERE ${where}`).pluck().get(...args);
const cardForWord = (db, word) => db.prepare('SELECT card_id, word, archived, clue FROM spelling_cards WHERE word = ? AND archived = 0').get(word);
const storeFiles = (audioDir, revision) => filesOnDisk(spellingStoreDir(audioDir, revision));
const storeDirs = (audioDir) => {
  const dir = path.join(audioDir, 'spelling');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const liveClue = (db, word) => db.prepare('SELECT clue FROM spelling_cards WHERE word = ? AND archived = 0').pluck().get(word);

describe('importing a reviewed clue sidecar', () => {
  it('writes every card\'s clue and keeps the revision, the store, the clips and the pointer', async () => {
    const { db, audioDir, tools } = setup('clues-first');
    const first = await importBank(BANK, { db, audioDir, tools });
    expect(first.code).toBe(0);
    const revision = first.result.revision;
    const beforeFiles = storeFiles(audioDir, revision);
    const beforeManifest = fs.readFileSync(path.join(spellingStoreDir(audioDir, revision), 'manifest.json'));
    const beforePointer = db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision');
    const beforeCalls = tools.calls.length;
    expect(liveClue(db, 'Apfel')).toBeNull();

    const outcome = await importBank(BANK, {
      db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: reviewFor(BANK, CLUE_TEXT),
    });
    expect(outcome.code).toBe(0);
    expect(outcome.result.summary).toMatchObject({ total: 3, added: 0, updated: 3, archived: 0, unchanged: 0 });
    expect(outcome.result.clues).toEqual({ total: 3, changed: 3, unchanged: 0 });
    expect(outcome.result.revision).toBe(revision); // a clue is not part of the audio identity
    expect(outcome.result.rendered).toBe(0);
    expect(tools.calls).toHaveLength(beforeCalls); // the synthesizer never saw a job
    expect(readBankRevision(db)).toBe(revision);
    expect(db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision'))
      .toEqual(beforePointer);
    expect(storeDirs(audioDir)).toEqual([revision]);
    expect(storeFiles(audioDir, revision)).toEqual(beforeFiles);
    expect(fs.readFileSync(path.join(spellingStoreDir(audioDir, revision), 'manifest.json'))).toEqual(beforeManifest);
    for (const word of Object.keys(CLUES)) expect(liveClue(db, word)).toBe(CLUES[word]);
    // The stored text is the validator's displayed form, not the raw sidecar string.
    expect(readLiveCards(db).map((card) => [card.word, card.clue]).sort()).toEqual([
      ['Apfel', CLUES.Apfel], ['Birne', CLUES.Birne], ['Straße', CLUES.Straße],
    ]);
  });

  it('a changed clue is an update of the same live row: same revision, same store, no synthesis', async () => {
    const { db, audioDir, tools } = setup('clues-change');
    await importBank(BANK, { db, audioDir, tools });
    const firstClues = await importBank(BANK, { db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: reviewFor(BANK, CLUE_TEXT) });
    expect(firstClues.code).toBe(0);
    const revision = firstClues.result.revision;
    const beforeFiles = storeFiles(audioDir, revision);
    const beforeCalls = tools.calls.length;
    const beforePointer = db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision');
    const cardIds = readLiveCards(db).map((card) => card.card_id).sort();

    const changed = jsonl(...clueRows({ Birne: 'Eine schmale Frucht mit Kerngehäuse.' }));
    const outcome = await importBank(BANK, { db, audioDir, tools, cluesText: changed, reviewText: reviewFor(BANK, changed) });
    expect(outcome.code).toBe(0);
    expect(outcome.result.revision).toBe(revision);
    expect(outcome.result.rendered).toBe(0);
    expect(outcome.result.clues).toEqual({ total: 3, changed: 1, unchanged: 2 });
    expect(outcome.result.summary).toMatchObject({ added: 0, updated: 1, archived: 0, unchanged: 2 });
    expect(tools.calls).toHaveLength(beforeCalls);
    expect(storeFiles(audioDir, revision)).toEqual(beforeFiles);
    expect(readBankRevision(db)).toBe(revision);
    expect(db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision')).toEqual(beforePointer);
    expect(readLiveCards(db).map((card) => card.card_id).sort()).toEqual(cardIds); // no new row, no archived one
    expect(liveClue(db, 'Birne')).toBe('Eine schmale Frucht mit Kerngehäuse.');
    expect(liveClue(db, 'Apfel')).toBe(CLUES.Apfel);
    expect(db.prepare('SELECT COUNT(*) FROM spelling_cards').pluck().get()).toBe(3);

    // Importing the same texts again is a no-op, clue count included.
    const again = await importBank(BANK, { db, audioDir, tools, cluesText: changed, reviewText: reviewFor(BANK, changed) });
    expect(again.code).toBe(0);
    expect(again.result.summary).toMatchObject({ added: 0, updated: 0, archived: 0, unchanged: 3 });
    expect(again.result.clues).toEqual({ total: 3, changed: 0, unchanged: 3 });
    expect(tools.calls).toHaveLength(beforeCalls);
  });

  it('a dry run reports the clue counts, the unchanged audio revision and the clips to render, without writing', async () => {
    const { db, audioDir, tools } = setup('clues-dry');
    await importBank(BANK, { db, audioDir, tools });
    const beforeCards = readLiveCards(db);
    const beforeRevision = readBankRevision(db);
    const beforeDirs = storeDirs(audioDir);
    const lines = [];

    const outcome = await importBank(BANK, {
      db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: reviewFor(BANK, CLUE_TEXT), dryRun: true, log: (line) => lines.push(line),
    });
    expect(outcome.code).toBe(0);
    expect(outcome.result.clues).toEqual({ total: 3, changed: 3, unchanged: 0 });
    expect(outcome.result.reviewDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(outcome.result.clipsToRender).toEqual([]);
    expect(lines.join('\n')).toContain('clues: 3/3 card(s), 3 new or changed, 0 unchanged');
    expect(lines.join('\n')).toContain('clips to render: 0');
    expect(lines.join('\n')).toContain('audio revision: unchanged');
    expect(lines.join('\n')).toContain('a clue is not audio');
    expect(lines.join('\n')).toContain(`bank revision: ${beforeRevision} (unchanged)`);

    expect(readLiveCards(db)).toEqual(beforeCards);
    expect(readBankRevision(db)).toBe(beforeRevision);
    expect(storeDirs(audioDir)).toEqual(beforeDirs);
  });

  it('a CSV-only dry run with nothing to do does not mention clues', async () => {
    const { db, audioDir, tools } = setup('csv-only-dry');
    const first = await importBank(BANK, { db, audioDir, tools });
    expect(first.code).toBe(0);
    const lines = [];
    const outcome = await importBank(BANK, { db, audioDir, tools, dryRun: true, log: (line) => lines.push(line) });
    expect(outcome.code).toBe(0);
    expect(outcome.result.revision).toBe(first.result.revision);
    expect(outcome.result.clipsToRender).toEqual([]);
    expect(outcome.result.clues.changed).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('audio revision: unchanged');
    expect(text).toContain('no new store and no synthesis is needed');
    expect(text).not.toContain('a clue is not audio');
  });

  it('a dry run with an unchanged revision but a defective clip reports the repair instead of promising no synthesis', async () => {
    const { db, audioDir, tools } = setup('clues-dry-repair');
    const first = await importBank(BANK, { db, audioDir, tools });
    expect(first.code).toBe(0);
    const revision = first.result.revision;
    const dir = spellingStoreDir(audioDir, revision);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const defective = manifest.clips.de.normal.Apfel;
    fs.truncateSync(path.join(dir, defective), 1);
    const lines = [];

    const outcome = await importBank(BANK, {
      db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: reviewFor(BANK, CLUE_TEXT), dryRun: true,
      log: (line) => lines.push(line),
    });
    expect(outcome.code).toBe(0);
    expect(outcome.result.revision).toBe(revision);
    expect(outcome.result.clipsToRender.length).toBeGreaterThan(0);
    const text = lines.join('\n');
    expect(text).toContain('audio revision: unchanged');
    expect(text).toContain('clip(s) are missing/defective and would be rendered/repaired');
    expect(text).not.toContain('no new store and no synthesis is needed');
    expect(fs.statSync(path.join(dir, defective)).size).toBe(1); // dry run wrote nothing
  });

  it('a corrected spelling still archives the old row, gives a new card id and keeps the old clue with the old row', async () => {
    const { db, audioDir, tools } = setup('clues-word-change');
    await importBank(BANK, { db, audioDir, tools });
    const firstClues = await importBank(BANK, { db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: reviewFor(BANK, CLUE_TEXT) });
    expect(firstClues.code).toBe(0);
    const oldRevision = firstClues.result.revision;
    const oldId = spellingCardId({ locale: 'de-AT', word: 'Apfel' });

    const fixedBank = csv(
      ['de-AT', 'Apfelx', 'Der Apfel ist rot.', 'Nomen'],
      ['de-AT', 'Birne', 'Die Birne ist süß.', 'Nomen'],
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
    );
    const fixedClues = jsonl(...clueRows({ Apfel: undefined, Apfelx: 'Eine runde Frucht, rot oder grün.' })
      .filter((row) => row.clue !== undefined));
    const outcome = await importBank(fixedBank, {
      db, audioDir, tools, cluesText: fixedClues, reviewText: reviewFor(fixedBank, fixedClues),
    });
    expect(outcome.code).toBe(0);
    expect(outcome.result.summary).toMatchObject({ added: 1, archived: 1, unchanged: 2 });
    expect(outcome.result.revision).not.toBe(oldRevision);

    const newId = spellingCardId({ locale: 'de-AT', word: 'Apfelx' });
    const oldRow = db.prepare('SELECT card_id, word, archived, clue FROM spelling_cards WHERE card_id = ? ORDER BY id').all(oldId);
    expect(oldRow).toEqual([expect.objectContaining({ card_id: oldId, word: 'Apfel', archived: 1, clue: CLUES.Apfel })]);
    expect(cardForWord(db, 'Apfelx')).toEqual(expect.objectContaining({ card_id: newId, archived: 0, clue: 'Eine runde Frucht, rot oder grün.' }));
    // The old revision and its store stay exactly as they were.
    expect(storeFiles(audioDir, oldRevision).length).toBeGreaterThan(0);
    expect(storeDirs(audioDir)).toContain(oldRevision);
  });
});


describe('invalid clues and a wrong release stop before audio and before any write', () => {
  it('refuses a missing clue, an unknown word, a duplicate word and a leaking text', async () => {
    const cases = [
      {
        name: 'missing clue',
        clues: jsonl(...clueRows().filter((row) => row.word !== 'Birne')),
        code: 'missing_clue',
      },
      {
        name: 'unknown word',
        clues: jsonl(...clueRows(), { word: 'Zitrone', clue: 'Eine saure gelbe Frucht.' }),
        code: 'unknown_word',
      },
      {
        name: 'duplicate word',
        clues: jsonl(...clueRows(), { word: 'Birne', clue: 'Noch einmal dasselbe Obst.' }),
        code: 'duplicate_word',
      },
      {
        name: 'target leak',
        clues: jsonl(...clueRows({ Apfel: 'Ein Apfel ist innen weiß.' })),
        code: 'target_leak',
      },
      {
        name: 'spelling hint',
        clues: jsonl(...clueRows({ Birne: 'Das Wort beginnt mit B und endet mit e.' })),
        code: 'spelling_hint',
      },
    ];
    for (const testCase of cases) {
      const { db, audioDir, tools } = setup(`invalid-${testCase.code}`);
      const first = await importBank(BANK, { db, audioDir, tools });
      const beforeCards = readLiveCards(db);
      const beforeRevision = readBankRevision(db);
      const beforeDirs = storeDirs(audioDir);
      const beforeCalls = tools.calls.length;
      const errors = [];

      // The export is the one for the good texts: the clue validation has to stop the import, before the review is looked at.
      const outcome = await importBank(BANK, {
        db, audioDir, tools, cluesText: testCase.clues, reviewText: reviewFor(BANK, CLUE_TEXT), error: (line) => errors.push(line),
      });

      expect(outcome.code, testCase.name).toBe(1);
      expect(outcome.error.name, testCase.name).toBe('SpellingClueError');
      expect(outcome.error.errors.map((e) => e.code), testCase.name).toContain(testCase.code);
      expect(errors.join('\n'), testCase.name).toContain('nothing was changed');
      expect(readLiveCards(db), testCase.name).toEqual(beforeCards);
      expect(readBankRevision(db), testCase.name).toBe(beforeRevision);
      expect(storeDirs(audioDir), testCase.name).toEqual(beforeDirs);
      expect(tools.calls, testCase.name).toHaveLength(beforeCalls);
      expect(readLiveCards(db).every((card) => card.clue === null), testCase.name).toBe(true);
      expect(count(db, 'spelling_cards'), testCase.name).toBe(3);
    }
  });

  it('refuses a flagged row, a stale digest and an incomplete approval', async () => {
    const flagged = JSON.parse(reviewFor(BANK, CLUE_TEXT));
    flagged.flagged = [{
      rowHash: flagged.approved[0], language: 'de-AT', word: 'Apfel', category: 'Nomen', clue: CLUES.Apfel, note: 'Bitte prüfen.',
    }];
    const incomplete = JSON.parse(reviewFor(BANK, CLUE_TEXT));
    incomplete.approved = incomplete.approved.slice(0, 2);
    const cases = [
      { name: 'flagged', review: JSON.stringify(flagged), code: 'flagged_rows' },
      { name: 'stale digest', review: reviewFor(BANK, CLUE_TEXT, { digest: 'b'.repeat(64) }), code: 'stale_review' },
      { name: 'incomplete approval', review: JSON.stringify(incomplete), code: 'incomplete_review' },
      { name: 'foreign hash', review: reviewFor(BANK, CLUE_TEXT, { approved: ['c'.repeat(64)] }), code: 'unknown_row' },
    ];
    for (const testCase of cases) {
      const { db, audioDir, tools } = setup(`review-${testCase.code}`);
      const first = await importBank(BANK, { db, audioDir, tools });
      const beforeCards = readLiveCards(db);
      const beforeRevision = readBankRevision(db);
      const beforeDirs = storeDirs(audioDir);
      const beforeCalls = tools.calls.length;
      const errors = [];

      const outcome = await importBank(BANK, {
        db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: testCase.review, error: (line) => errors.push(line),
      });
      expect(outcome.code, testCase.name).toBe(1);
      expect(outcome.error.name, testCase.name).toBe('SpellingReviewError');
      expect(outcome.error.violations.map((v) => v.code), testCase.name).toContain(testCase.code);
      expect(errors.join('\n'), testCase.name).toContain('nothing was changed');
      expect(readLiveCards(db), testCase.name).toEqual(beforeCards);
      expect(readBankRevision(db), testCase.name).toBe(beforeRevision);
      expect(storeDirs(audioDir), testCase.name).toEqual(beforeDirs);
      expect(tools.calls, testCase.name).toHaveLength(beforeCalls);
      expect(first.result.revision, testCase.name).toBe(beforeRevision);
    }
  });

  it('refuses both inputs when only one of them is given', async () => {
    const { db, audioDir, tools } = setup('half-pair');
    const onlyClues = await importBank(BANK, { db, audioDir, tools, cluesText: CLUE_TEXT });
    expect(onlyClues.code).toBe(1);
    expect(onlyClues.error.message).toMatch(/--clues and --review are given together/);
    const onlyReview = await importBank(BANK, { db, audioDir, tools, reviewText: reviewFor(BANK, CLUE_TEXT) });
    expect(onlyReview.code).toBe(1);
    expect(readLiveCards(db)).toEqual([]);
    expect(storeDirs(audioDir)).toEqual([]);
    expect(tools.calls).toHaveLength(0);
  });

  it('a checked pair is what checkClueInputs returns, and the digest is the review\'s', () => {
    const checked = checkClueInputs(BANK, CLUE_TEXT, reviewFor(BANK, CLUE_TEXT));
    expect([...checked.cluesByWord.keys()]).toEqual(['Apfel', 'Birne', 'Straße']);
    expect(checked.cluesByWord.get('Straße')).toBe(CLUES.Straße);
    expect(checked.reviewDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(() => checkClueInputs(BANK, CLUE_TEXT, reviewFor(BANK, CLUE_TEXT, { version: 2 })))
      .toThrow(/review does not release this bank/);
  });
});

describe('the publisher re-validates clues and binds the review digest itself', () => {
  const validClues = () => new Map(Object.entries(CLUES));
  const cases = [
    {
      name: 'a missing clue entry',
      clues: new Map(Object.entries(CLUES).filter(([word]) => word !== 'Birne')),
      digest: null,
      errorName: 'SpellingClueError',
      code: 'missing_clue',
    },
    {
      name: 'a too short clue value',
      clues: new Map(validClues()).set('Birne', 'Kurz.'),
      digest: null,
      errorName: 'SpellingClueError',
      code: 'invalid_length',
    },
    {
      name: 'a leaking clue value',
      clues: new Map(validClues()).set('Apfel', 'Ein Apfel ist innen weiß.'),
      digest: null,
      errorName: 'SpellingClueError',
      code: 'target_leak',
    },
    {
      name: 'a duplicate clue text',
      clues: new Map(validClues()).set('Birne', CLUES.Apfel),
      digest: null,
      errorName: 'SpellingClueError',
      code: 'duplicate_clue',
      line: 3,
    },
    {
      name: 'a spelling hint',
      clues: new Map(validClues()).set('Birne', 'Buchstabiere das Wort bitte.'),
      digest: null,
      errorName: 'SpellingClueError',
      code: 'spelling_hint',
    },
    {
      name: 'a non-string clue value',
      clues: new Map(validClues()).set('Birne', null),
      digest: null,
      errorName: 'SpellingClueError',
      code: 'invalid_row',
    },
    {
      name: 'a wrong review digest',
      clues: validClues(),
      digest: 'b'.repeat(64),
      errorName: 'SpellingReviewError',
      code: 'stale_review',
    },
    {
      name: 'no review digest at all',
      clues: validClues(),
      digest: null,
      errorName: 'SpellingReviewError',
      code: 'stale_review',
    },
  ];

  for (const testCase of cases) {
    it(`refuses ${testCase.name} before writing anything`, async () => {
      const { db, audioDir, tools } = setup(`direct-publish-${testCase.name.replace(/\W+/g, '-')}`);
      const first = await importBank(BANK, { db, audioDir, tools });
      expect(first.code).toBe(0);
      const beforeCards = readLiveCards(db);
      const beforeRevision = readBankRevision(db);
      const beforeDirs = storeDirs(audioDir);
      const beforeCalls = tools.calls.length;
      let caught = null;
      try {
        await publishDirect(BANK, { db, audioDir, tools, cluesByWord: testCase.clues, reviewDigest: testCase.digest });
      } catch (err) {
        caught = err;
      }
      expect(caught).not.toBeNull();
      expect(caught.name).toBe(testCase.errorName);
      if (testCase.errorName === 'SpellingClueError') {
        expect(caught).toBeInstanceOf(SpellingClueError);
        expect(caught.errors.map((e) => e.code)).toContain(testCase.code);
        if (testCase.line !== undefined) {
          expect(caught.errors.find((e) => e.code === testCase.code).line).toBe(testCase.line);
        }
      } else {
        expect(caught).toBeInstanceOf(SpellingReviewError);
        expect(caught.violations.map((e) => e.code)).toContain(testCase.code);
      }
      expect(readLiveCards(db)).toEqual(beforeCards);
      expect(readBankRevision(db)).toBe(beforeRevision);
      expect(storeDirs(audioDir)).toEqual(beforeDirs);
      expect(tools.calls).toHaveLength(beforeCalls);
      expect(readLiveCards(db).every((card) => card.clue === null)).toBe(true);
    });
  }
});

describe('a CSV-only import of a bank that already has clues', () => {
  it('is refused with clues_required, in a real run and in a dry run, before staging or rendering', async () => {
    const { db, audioDir, tools } = setup('clues-required');
    await importBank(BANK, { db, audioDir, tools });
    const withClues = await importBank(BANK, { db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: reviewFor(BANK, CLUE_TEXT) });
    expect(withClues.code).toBe(0);
    const beforeCards = readLiveCards(db);
    const beforeRevision = readBankRevision(db);
    const beforeDirs = storeDirs(audioDir);
    const beforeCalls = tools.calls.length;

    for (const dryRun of [false, true]) {
      const errors = [];
      const outcome = await importBank(BANK, { db, audioDir, tools, dryRun, error: (line) => errors.push(line) });
      expect(outcome.code).toBe(1);
      expect(outcome.error.name).toBe('SpellingCluesRequiredError');
      expect(outcome.error.code).toBe('clues_required');
      expect(outcome.error.reason).toBe('live bank has clues; supply --clues and --review');
      expect(errors).toContain('clues_required: live bank has clues; supply --clues and --review');
      expect(readLiveCards(db)).toEqual(beforeCards);
      expect(readBankRevision(db)).toBe(beforeRevision);
      expect(storeDirs(audioDir)).toEqual(beforeDirs);
      expect(tools.calls).toHaveLength(beforeCalls);
    }
  });

  it('keeps working for a bank without clues and writes no clue at all', async () => {
    const { db, audioDir } = setup('clues-absent');
    const outcome = await importBank(BANK, { db, audioDir });
    expect(outcome.code).toBe(0);
    expect(outcome.result.clues).toEqual({ total: 0, changed: 0, unchanged: 0 });
    expect(outcome.result.reviewDigest).toBeNull();
    expect(readLiveCards(db).every((card) => card.clue === null)).toBe(true);
  });
});


describe('the clue files are read strictly and once, before config, database or sudo', () => {
  const withEnv = async (env, run) => {
    const previous = {};
    for (const [key, value] of Object.entries(env)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      return await run();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  it('refuses a clue file that is not valid UTF-8 before it reads the database', async () => {
    const dir = path.join(tmpRoot, 'strict-utf8');
    fs.mkdirSync(dir, { recursive: true });
    const bankFile = path.join(dir, 'bank.csv');
    const cluesFile = path.join(dir, 'clues.jsonl');
    const reviewFile = path.join(dir, 'review.json');
    fs.writeFileSync(bankFile, BANK);
    fs.writeFileSync(cluesFile, Buffer.concat([Buffer.from('{"word":"Apfel","clue":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
    fs.writeFileSync(reviewFile, reviewFor(BANK, CLUE_TEXT));
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const errors = [];
    const error = vi.spyOn(console, 'error').mockImplementation((line) => errors.push(String(line)));
    try {
      const code = await withEnv({ ANZO_DATA_DIR: dataDir, ANZO_DOTENV: '0', ANZO_SPELLING_AUDIO_SECRET: NAMING_KEY },
        () => main([bankFile, '--clues', cluesFile, '--review', reviewFile, '--dry-run']));
      expect(code).toBe(1);
      expect(errors.join('\n')).toContain('invalid_utf8');
      expect(fs.readdirSync(dataDir)).toEqual([]); // no database was created or opened
    } finally {
      error.mockRestore();
    }
  });
});

// On an installation the three texts travel on stdin inside one reserved envelope, through the same two sudoers argument
// lists as before: no path, no option and no clue in an argument. A wrong version or a broken envelope is refused and
// never read as if it were the CSV.
describe('the stdin envelope of a clue import', () => {
  const envelope = encodeImportEnvelope({ csvText: BANK, cluesText: CLUE_TEXT, reviewText: '{"version":1}' });

  it('writes and reads the exact version-1 envelope', () => {
    expect(envelope.startsWith(`${IMPORT_ENVELOPE}${IMPORT_ENVELOPE_VERSION}\n`)).toBe(true);
    expect(envelope).toBe(`${IMPORT_ENVELOPE}1\n${JSON.stringify({ csvText: BANK, cluesText: CLUE_TEXT, reviewText: '{"version":1}' })}`);
    expect(decodeImportEnvelope(envelope)).toEqual({ ok: true, csvText: BANK, cluesText: CLUE_TEXT, reviewText: '{"version":1}' });
  });

  it('refuses an unknown version, a broken body, other members and a non-string member', () => {
    const body = JSON.stringify({ csvText: BANK, cluesText: CLUE_TEXT, reviewText: 'x' });
    const cases = [
      ['wrong version', `${IMPORT_ENVELOPE}2\n${body}`, /unsupported envelope version "2"/],
      ['no first line', body, /expected/],
      ['broken JSON', `${IMPORT_ENVELOPE}1\n{"csvText":`, /not valid JSON/],
      ['reordered members', `${IMPORT_ENVELOPE}1\n${JSON.stringify({ cluesText: CLUE_TEXT, csvText: BANK, reviewText: 'x' })}`, /canonical form/],
      ['duplicate member', `${IMPORT_ENVELOPE}1\n{"csvText":"a","csvText":"b","cluesText":"c","reviewText":"d"}`, /canonical form|not valid JSON/],
      ['missing member', `${IMPORT_ENVELOPE}1\n${JSON.stringify({ csvText: BANK, cluesText: CLUE_TEXT })}`, /misses "reviewText"/],
      ['unknown member', `${IMPORT_ENVELOPE}1\n${JSON.stringify({ csvText: BANK, cluesText: CLUE_TEXT, reviewText: 'x', path: '/etc/shadow' })}`, /unknown member/],
      ['non-string member', `${IMPORT_ENVELOPE}1\n${JSON.stringify({ csvText: BANK, cluesText: 42, reviewText: 'x' })}`, /must be a string/],
      ['not an object', `${IMPORT_ENVELOPE}1\n["a","b","c"]`, /one JSON object/],
    ];
    for (const [name, text, reason] of cases) {
      const decoded = decodeImportEnvelope(text);
      expect(decoded.ok, name).toBe(false);
      expect(decoded.reason, name).toMatch(reason);
    }
  });

  it('the launcher sends the envelope instead of the raw CSV, on the same argument lists', () => {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, signal: null, stdout: `${WORKER_STARTED}ok\n` };
    };
    for (const [dryRun, tail] of [[false, ['--stdin']], [true, ['--stdin', '--dry-run']]]) {
      calls.length = 0;
      expect(launchInstalledImport(BANK, {
        dryRun, cluesText: CLUE_TEXT, reviewText: '{"version":1}', spawn, namingKey: NAMING_KEY, out: () => {}, error: () => {},
      }).code).toBe(0);
      expect(calls[0].args).toEqual(['-n', '-u', 'anzo', '/usr/bin/node', '/opt/anzo/scripts/spelling/import.js', ...tail]);
      expect(calls[0].options.input).toBe(envelope);
      for (const arg of calls[0].args) {
        expect(arg).not.toContain('Apfel');
        expect(arg).not.toContain('Klasse');
      }
    }
    // Without the pair the CSV still travels alone, exactly as before.
    calls.length = 0;
    expect(launchInstalledImport(BANK, { spawn, namingKey: NAMING_KEY, out: () => {}, error: () => {} }).code).toBe(0);
    expect(calls[0].options.input).toBe(BANK);
  });
});

// A clue edit keeps the revision, so the existing revision check alone could not see a concurrent text change: the import
// remembers the exact live rows it planned against and refuses to overwrite them.
describe('a clue that changes while the import is preparing', () => {
  it('is not overwritten, and the import stops without moving the revision', async () => {
    const { db, audioDir, tools } = setup('clues-race');
    await importBank(BANK, { db, audioDir, tools });
    await importBank(BANK, { db, audioDir, tools, cluesText: CLUE_TEXT, reviewText: reviewFor(BANK, CLUE_TEXT) });
    const revision = readBankRevision(db);
    const beforePointer = db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision');
    const concurrent = 'Jemand anderes hat den Text geändert.';
    const errors = [];

    const outcome = await importBank(BANK, {
      db,
      audioDir,
      tools,
      cluesText: jsonl(...clueRows({ Apfel: 'Eine Frucht, die rot oder grün ist.' })),
      reviewText: reviewFor(BANK, jsonl(...clueRows({ Apfel: 'Eine Frucht, die rot oder grün ist.' }))),
      error: (line) => errors.push(line),
      hooks: {
        // Between reading the live bank and the transaction: another run commits a different text for the same row.
        afterStoreInstall() {
          db.prepare('UPDATE spelling_cards SET clue = ? WHERE word = ? AND archived = 0').run(concurrent, 'Apfel');
        },
      },
    });

    expect(outcome.code).toBe(1);
    expect(outcome.error.message).toBe('bank changed while preparing this import; rerun the import');
    expect(errors.join('\n')).toContain('nothing was changed');
    expect(liveClue(db, 'Apfel')).toBe(concurrent);
    expect(liveClue(db, 'Birne')).toBe(CLUES.Birne);
    expect(readBankRevision(db)).toBe(revision);
    expect(db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision'))
      .toEqual(beforePointer);
  });
});
