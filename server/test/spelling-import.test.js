// The operator import: validate a CSV bank, render its clips into an immutable per-revision store, publish cards /
// archives / the bank revision in one transaction, and keep progress, runs and attempts untouched. The audio is rendered
// by the real renderer with a fake synthesizer and encoder into a temporary directory and a synthetic German voice.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openMemoryDb, runMigrations } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import { readBankRevision, readLiveCards, spellingStoreDir } from '../../scripts/spelling/publish.js';
import { spellingClipFile } from '../src/audio/store.js';
import { filesOnDisk } from '../../scripts/render-audio/render.js';
import { launchInstalledImport, main, NAMING_KEY_REQUIRED, runImport, WORKER_STARTED } from '../../scripts/spelling/import.js';
import { migrationFixture } from './migration-files.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-render-spelling-import-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const HEADER = 'language,word,example_sentence,category\n';
const LOCALES = ['de-AT'];
// The clip-naming secret every import in this file is given (ANZO_SPELLING_AUDIO_SECRET in an installation).
const NAMING_KEY = 'a1'.repeat(32);
const VOICES = {
  de: {
    voice: 'de_DE-test-medium', speaker: null, lengthScale: 1.1, slowLengthScale: 1.6,
    carrier: { text: 'Das Wort:', kinds: ['word', 'short'] },
  },
};
const csv = (...rows) => HEADER + rows.map((r) => r.join(',')).join('\n') + (rows.length ? '\n' : '');

/** A real runRender with a fake synthesizer that writes a little file per clip; the encoder copies it. */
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

const userId = (db, name = 'kid1') => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(name);
const count = (db, table, where = '1 = 1', ...args) => db.prepare(`SELECT COUNT(*) FROM ${table} WHERE ${where}`).pluck().get(...args);

function addProgress(db, cardId, { strength = 3, dueDay = '2030-01-01', user = userId(db) } = {}) {
  db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
    VALUES (?, ?, ?, ?, '2026-09-01T08:00:00.000Z', '2026-09-01T08:00:00.000Z')`).run(user, cardId, strength, dueDay);
  return db.prepare('SELECT * FROM spelling_progress WHERE user_id = ? AND card_id = ?').get(user, cardId);
}

const progressRows = (db, cardId) => db.prepare('SELECT * FROM spelling_progress WHERE card_id = ? ORDER BY user_id').all(cardId);
const cardRows = (db, cardId) => db.prepare('SELECT * FROM spelling_cards WHERE card_id = ? ORDER BY id').all(cardId);
const storeDir = (audioDir, revision) => spellingStoreDir(audioDir, revision);
const storeManifest = (audioDir, revision) => JSON.parse(fs.readFileSync(path.join(storeDir(audioDir, revision), 'manifest.json'), 'utf8'));
const storeFiles = (audioDir, revision) => filesOnDisk(storeDir(audioDir, revision));
const storeDirs = (audioDir) => {
  const dir = path.join(audioDir, 'spelling');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const courseManifest = (audioDir) => JSON.parse(fs.readFileSync(path.join(audioDir, 'manifest.json'), 'utf8'));

const BANK = csv(
  ['de-AT', 'Apfel', 'Der Apfel ist rot.', 'Nomen'],
  ['de-AT', 'Birne', 'Die Birne ist süß.', 'Nomen'],
  ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
);

describe('spelling bank import', () => {
  it('publishes a first bank with stable ids, a revision and an immutable store of word and example clips', async () => {
    const { db, audioDir } = setup('first');
    const outcome = await importBank(BANK, { db, audioDir });
    expect(outcome.code).toBe(0);
    expect(outcome.result.summary).toMatchObject({ total: 3, added: 3, updated: 0, archived: 0, unchanged: 0 });
    expect(outcome.result.revision).toMatch(/^spelling-[0-9a-f]{16}$/);

    const live = readLiveCards(db);
    expect(live.map((c) => c.word).sort()).toEqual(['Apfel', 'Birne', 'Straße']);
    expect(live.find((c) => c.word === 'Apfel').card_id).toBe('d8b6bb1a672170ab');
    expect(live.find((c) => c.word === 'Birne').card_id).toBe('d4f166c86a432cf4');
    expect(live.find((c) => c.word === 'Straße').card_id).toBe('280a88529e237dfd');
    expect(readBankRevision(db)).toBe(outcome.result.revision);
    expect(outcome.result.store).toBe(storeDir(audioDir, outcome.result.revision));

    const man = storeManifest(audioDir, outcome.result.revision);
    for (const [word, sentence] of [['Apfel', 'Der Apfel ist rot.'], ['Birne', 'Die Birne ist süß.'], ['Straße', 'Die Straße ist lang.']]) {
      expect(man.clips.de.normal[word]).toMatch(/^de\/[0-9a-f]{16}\.mp3$/);
      expect(man.clips.de.slow[word]).toMatch(/^de\/[0-9a-f]{16}\.mp3$/);
      expect(man.clips.de.normal[sentence]).toMatch(/^de\/[0-9a-f]{16}\.mp3$/);
      expect(man.clips.de.slow[sentence]).toMatch(/^de\/[0-9a-f]{16}\.mp3$/);
      for (const file of [man.clips.de.normal[word], man.clips.de.slow[word], man.clips.de.normal[sentence], man.clips.de.slow[sentence]]) {
        expect(fs.existsSync(path.join(storeDir(audioDir, outcome.result.revision), file))).toBe(true);
      }
    }
    expect(man.clips.de.normal).not.toHaveProperty('Haus');
    // Course audio and spelling audio have separate owners: an import writes no course manifest.
    expect(fs.existsSync(path.join(audioDir, 'manifest.json'))).toBe(false);
  });

  it('is idempotent: the same file changes no card, no progress and renders nothing again', async () => {
    const { db, audioDir, tools } = setup('again');
    const first = await importBank(BANK, { db, audioDir, tools });
    const revision = first.result.revision;
    const cardId = spellingCardId({ locale: 'de-AT', word: 'Apfel' });
    addProgress(db, cardId);
    const beforeCards = readLiveCards(db);
    const beforeSettings = db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision');
    const beforeFiles = storeFiles(audioDir, revision);
    const beforeCalls = tools.calls.length;

    const again = await importBank(BANK, { db, audioDir, tools });
    expect(again.code).toBe(0);
    expect(again.result.summary).toMatchObject({ added: 0, updated: 0, archived: 0, unchanged: 3 });
    expect(again.result.revision).toBe(revision);
    expect(again.result.rendered).toBe(0);
    expect(tools.calls).toHaveLength(beforeCalls); // the synthesizer never saw a job
    expect(readLiveCards(db)).toEqual(beforeCards);
    expect(count(db, 'spelling_cards')).toBe(3);
    expect(progressRows(db, cardId)).toEqual([expect.objectContaining({ strength: 3, due_day: '2030-01-01' })]);
    expect(db.prepare('SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?').get('spellingBankRevision')).toEqual(beforeSettings);
    expect(storeFiles(audioDir, revision)).toEqual(beforeFiles);
    expect(storeDirs(audioDir)).toEqual([revision]);
  });

  it('keeps ids, progress, runs and attempts when rows are only reordered', async () => {
    const { db, audioDir, tools } = setup('reorder');
    const first = await importBank(BANK, { db, audioDir, tools });
    const cardId = spellingCardId({ locale: 'de-AT', word: 'Birne' });
    const progress = addProgress(db, cardId);
    const runId = db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, started_at, prompt_secret) VALUES (?, ?, ?, ?)`)
      .run(userId(db), first.result.revision, '2026-09-01T08:00:00.000Z', 'b'.repeat(64)).lastInsertRowid;
    db.prepare(`INSERT INTO spelling_attempts (run_id, user_id, card_id, first_attempt, submitted_text, correct, submitted_at)
      VALUES (?, ?, ?, 1, 'Birne', 1, '2026-09-01T08:01:00.000Z')`).run(runId, userId(db), cardId);
    const beforeIds = readLiveCards(db).map((c) => c.card_id).sort();
    const beforeRun = db.prepare('SELECT * FROM spelling_runs WHERE id = ?').get(runId);
    const beforeAttempt = db.prepare('SELECT * FROM spelling_attempts WHERE run_id = ?').get(runId);
    const beforeFiles = storeFiles(audioDir, first.result.revision);
    const beforeCalls = tools.calls.length;

    const reordered = csv(
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
      ['de-AT', 'Apfel', 'Der Apfel ist rot.', 'Nomen'],
      ['de-AT', 'Birne', 'Die Birne ist süß.', 'Nomen'],
    );
    const outcome = await importBank(reordered, { db, audioDir, tools });
    expect(outcome.code).toBe(0);
    expect(outcome.result.summary).toMatchObject({ added: 0, updated: 0, archived: 0, unchanged: 3 });
    expect(outcome.result.revision).toBe(first.result.revision);
    expect(tools.calls).toHaveLength(beforeCalls);
    expect(readLiveCards(db).map((c) => c.card_id).sort()).toEqual(beforeIds);
    expect(progressRows(db, cardId)).toEqual([progress]);
    expect(db.prepare('SELECT * FROM spelling_runs WHERE id = ?').get(runId)).toEqual(beforeRun);
    expect(db.prepare('SELECT * FROM spelling_attempts WHERE run_id = ?').get(runId)).toEqual(beforeAttempt);
    expect(storeFiles(audioDir, first.result.revision)).toEqual(beforeFiles);
  });

  it('a corrected spelling gets a new card id, archives the old row, keeps its progress and the old store', async () => {
    const { db, audioDir } = setup('fix');
    const first = await importBank(BANK, { db, audioDir });
    const oldId = spellingCardId({ locale: 'de-AT', word: 'Apfel' });
    const progress = addProgress(db, oldId);
    const oldRevision = first.result.revision;
    const oldFiles = storeFiles(audioDir, oldRevision);
    const oldManifestBytes = fs.readFileSync(path.join(storeDir(audioDir, oldRevision), 'manifest.json'));

    const fixed = csv(
      ['de-AT', 'Apfelx', 'Der Apfel ist rot.', 'Nomen'],
      ['de-AT', 'Birne', 'Die Birne ist süß.', 'Nomen'],
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
    );
    const outcome = await importBank(fixed, { db, audioDir });
    expect(outcome.code).toBe(0);
    expect(outcome.result.summary).toMatchObject({ added: 1, archived: 1, unchanged: 2 });
    expect(outcome.result.revision).not.toBe(oldRevision);

    const newId = spellingCardId({ locale: 'de-AT', word: 'Apfelx' });
    expect(newId).not.toBe(oldId);
    const oldRows = cardRows(db, oldId);
    expect(oldRows).toHaveLength(1);
    expect(oldRows[0]).toMatchObject({ card_id: oldId, word: 'Apfel', archived: 1 });
    expect(oldRows[0].archived_at).toEqual(expect.any(String));
    expect(cardRows(db, newId)).toEqual([expect.objectContaining({ card_id: newId, word: 'Apfelx', archived: 0, archived_at: null })]);
    expect(readLiveCards(db).map((c) => c.word).sort()).toEqual(['Apfelx', 'Birne', 'Straße']);
    expect(progressRows(db, oldId)).toEqual([progress]);
    expect(progressRows(db, newId)).toEqual([]);
    expect(readBankRevision(db)).toBe(outcome.result.revision);

    const man = storeManifest(audioDir, outcome.result.revision);
    expect(man.clips.de.normal.Apfel).toBeUndefined();
    expect(man.clips.de.normal.Apfelx).toBeDefined();
    expect(storeFiles(audioDir, outcome.result.revision)).not.toEqual(oldFiles);
    // The old revision is immutable: its manifest and every clip a pinned round can name are still there.
    expect(fs.readFileSync(path.join(storeDir(audioDir, oldRevision), 'manifest.json'))).toEqual(oldManifestBytes);
    expect(storeFiles(audioDir, oldRevision)).toEqual(oldFiles);
    for (const file of oldFiles) expect(fs.existsSync(path.join(storeDir(audioDir, oldRevision), file))).toBe(true);
  });

  it('archives a dropped word instead of deleting it, keeps its progress and its store, and finds the same id on re-add', async () => {
    const { db, audioDir } = setup('drop');
    const first = await importBank(BANK, { db, audioDir });
    const birneId = spellingCardId({ locale: 'de-AT', word: 'Birne' });
    const progress = addProgress(db, birneId);
    const firstFiles = storeFiles(audioDir, first.result.revision);

    const dropped = csv(
      ['de-AT', 'Apfel', 'Der Apfel ist rot.', 'Nomen'],
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
    );
    const outcome = await importBank(dropped, { db, audioDir });
    expect(outcome.code).toBe(0);
    expect(outcome.result.summary).toMatchObject({ added: 0, archived: 1, unchanged: 2 });
    expect(cardRows(db, birneId)).toEqual([expect.objectContaining({ card_id: birneId, word: 'Birne', archived: 1 })]);
    expect(count(db, 'spelling_cards', 'card_id = ?', birneId)).toBe(1);
    expect(progressRows(db, birneId)).toEqual([progress]);
    expect(readLiveCards(db).map((c) => c.word).sort()).toEqual(['Apfel', 'Straße']);
    // The dropped bank's store stays for rounds pinned to it.
    expect(storeFiles(audioDir, first.result.revision)).toEqual(firstFiles);

    const readded = await importBank(BANK, { db, audioDir });
    expect(readded.code).toBe(0);
    expect(readded.result.summary).toMatchObject({ added: 1, archived: 0, unchanged: 2 });
    expect(cardRows(db, birneId)).toHaveLength(2);
    expect(cardRows(db, birneId).filter((r) => r.archived === 0)).toEqual([expect.objectContaining({ word: 'Birne' })]);
    expect(progressRows(db, birneId)).toEqual([progress]);
    expect(readded.result.revision).toBe(first.result.revision); // the same bank as before the drop
    expect(readded.result.rendered).toBe(0); // its immutable store is still installed
    expect(readLiveCards(db).map((c) => c.word).sort()).toEqual(['Apfel', 'Birne', 'Straße']);
  });

  it('an invalid bank prints line-numbered errors and changes nothing', async () => {
    const { db, audioDir, tools } = setup('invalid');
    const first = await importBank(BANK, { db, audioDir, tools });
    const beforeCards = readLiveCards(db);
    const beforeFiles = storeFiles(audioDir, first.result.revision);
    const beforeDirs = storeDirs(audioDir);
    const beforeCalls = tools.calls.length;
    const invalid = csv(
      ['de-AT', 'Apfel', 'Der Apfel ist rot.', 'Nomen'],
      ['de-AT', 'Apfel', 'Ein zweiter Apfel.', 'Nomen'],
      ['de-AT', 'Birne', 'Die Birne ist süß.', 'Nomen'],
    );
    const errors = [];
    const outcome = await importBank(invalid, { db, audioDir, tools, error: (line) => errors.push(line) });
    expect(errors).toContain('  line 3: word: duplicate word "Apfel" for language "de-AT" (first seen on line 2)');
    expect(outcome.code).toBe(1);
    expect(outcome.result).toBeUndefined();
    expect(outcome.error.name).toBe('SpellingBankError');
    expect(outcome.error.errors).toEqual([
      { line: 3, field: 'word', reason: 'duplicate word "Apfel" for language "de-AT" (first seen on line 2)' },
    ]);
    expect(readLiveCards(db)).toEqual(beforeCards);
    expect(readBankRevision(db)).toBe(first.result.revision);
    expect(storeDirs(audioDir)).toEqual(beforeDirs);
    expect(storeFiles(audioDir, first.result.revision)).toEqual(beforeFiles);
    expect(tools.calls).toHaveLength(beforeCalls);
    expect(count(db, 'spelling_cards')).toBe(3);
  });

  it('refuses a word over the spelling answer limit before rendering any audio', async () => {
    const { db, audioDir, tools } = setup('word-limit');
    const errors = [];
    const outcome = await importBank(csv(['de-AT', 'a'.repeat(5001), '', 'Nomen']), {
      db, audioDir, tools, error: (line) => errors.push(line),
    });

    expect(outcome.code).toBe(1);
    expect(outcome.error.name).toBe('SpellingBankError');
    expect(outcome.error.errors).toEqual([{
      line: 2,
      field: 'word',
      reason: 'word is longer than 5000 characters; a spelling answer must fit the request body',
    }]);
    expect(errors).toContain('  line 2: word: word is longer than 5000 characters; a spelling answer must fit the request body');
    expect(tools.calls).toHaveLength(0);
    expect(readLiveCards(db)).toEqual([]);
    expect(fs.existsSync(path.join(audioDir, 'manifest.json'))).toBe(false);
  });

  it('--dry-run reports added, updated, archived, unchanged and the clips to render without writing anything', async () => {
    const { db, audioDir, tools } = setup('dry');
    const first = await importBank(BANK, { db, audioDir, tools });
    const beforeCards = readLiveCards(db);
    const beforeRevision = readBankRevision(db);
    const beforeDirs = storeDirs(audioDir);
    const beforeCalls = tools.calls.length;

    const changed = csv(
      ['de-AT', 'Apfel', 'Ein grüner Apfel.', 'Nomen'], // updated example sentence
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
      ['de-AT', 'Haus', '', 'Nomen'], // added, no example
    );
    const outcome = await importBank(changed, { db, audioDir, tools, dryRun: true });
    expect(outcome.code).toBe(0);
    expect(outcome.result).toMatchObject({
      dryRun: true,
      storeInstalled: false,
      summary: { total: 3, added: 1, updated: 1, archived: 1, unchanged: 1, addedWords: ['Haus'], updatedWords: ['Apfel'], archivedWords: ['Birne'] },
    });
    // A new immutable store holds the whole new bank: Apfel and Straße word+example, Haus word only.
    expect(outcome.result.clipsToRender).toHaveLength(10);
    expect(outcome.result.clipsToDelete).toEqual([]);
    expect(outcome.result.revision).not.toBe(beforeRevision);

    expect(readLiveCards(db)).toEqual(beforeCards);
    expect(readBankRevision(db)).toBe(beforeRevision);
    expect(storeDirs(audioDir)).toEqual(beforeDirs);
    expect(tools.calls).toHaveLength(beforeCalls);
    expect(count(db, 'spelling_cards')).toBe(3);
    expect(fs.existsSync(path.join(audioDir, 'manifest.json'))).toBe(false);

    // Once that bank is published, a dry-run of the same file reports the store as already installed and renders nothing.
    expect((await importBank(changed, { db, audioDir, tools })).code).toBe(0);
    const again = await importBank(changed, { db, audioDir, tools, dryRun: true });
    expect(again.result.storeInstalled).toBe(true);
    expect(again.result.clipsToRender).toEqual([]);
    expect(storeDirs(audioDir)).toEqual([first.result.revision, readBankRevision(db)].sort());
  });

  it('an interrupted publish after rendering but before the commit leaves the previous bank live', async () => {
    const { db, audioDir, tools } = setup('interrupted');
    const first = await importBank(BANK, { db, audioDir, tools });
    const cardId = spellingCardId({ locale: 'de-AT', word: 'Apfel' });
    const progress = addProgress(db, cardId);
    const beforeCards = readLiveCards(db);
    const beforeRevision = readBankRevision(db);
    const oldStore = storeDir(audioDir, beforeRevision);
    const oldManifestBytes = fs.readFileSync(path.join(oldStore, 'manifest.json'));
    const oldAudioFiles = storeFiles(audioDir, beforeRevision);

    const changed = csv(
      ['de-AT', 'Apfelx', 'Der grüne Apfel.', 'Nomen'],
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
      ['de-AT', 'Haus', '', 'Nomen'],
    );
    const interrupted = await importBank(changed, {
      db, audioDir, tools,
      hooks: { beforeCommit() { throw new Error('simulated crash between render and commit'); } },
    });
    expect(interrupted.code).toBe(1);
    expect(interrupted.error.message).toMatch(/simulated crash/);
    expect(readLiveCards(db)).toEqual(beforeCards);
    expect(readBankRevision(db)).toBe(beforeRevision);
    expect(count(db, 'spelling_cards')).toBe(3);
    expect(progressRows(db, cardId)).toEqual([progress]);
    expect(count(db, 'spelling_attempts')).toBe(0);
    // The committed bank's store is untouched, every clip it names is still on disk.
    expect(fs.readFileSync(path.join(oldStore, 'manifest.json'))).toEqual(oldManifestBytes);
    expect(storeFiles(audioDir, beforeRevision)).toEqual(oldAudioFiles);
    for (const relativePath of oldAudioFiles) expect(fs.existsSync(path.join(oldStore, relativePath))).toBe(true);
    expect(readLiveCards(db).some((c) => c.word === 'Apfelx' || c.word === 'Haus')).toBe(false);

    const retried = await importBank(changed, { db, audioDir });
    expect(retried.code).toBe(0);
    expect(retried.error).toBeUndefined();
    expect(retried.result.revision).not.toBe(first.result.revision);
    expect(readLiveCards(db).map((c) => c.word).sort()).toEqual(['Apfelx', 'Haus', 'Straße']);
  });

  it('installs the new bank store and every clip it names before the database pointer commits', async () => {
    const { db, audioDir } = setup('before-pointer');
    const first = await importBank(BANK, { db, audioDir });
    const changed = csv(
      ['de-AT', 'Apfelx', 'Der grüne Apfel.', 'Nomen'],
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
      ['de-AT', 'Haus', '', 'Nomen'],
    );
    let pointerAtHook = null;
    let seen = null;
    const outcome = await importBank(changed, {
      db, audioDir,
      hooks: {
        beforeCommit({ plan }) {
          pointerAtHook = readBankRevision(db);
          const man = storeManifest(audioDir, plan.revision);
          seen = { revision: plan.revision, files: Object.keys(man.files).sort() };
          for (const card of plan.cards) {
            expect(man.clips.de.normal[card.word]).toBeDefined();
            expect(man.clips.de.slow[card.word]).toBeDefined();
          }
        },
      },
    });
    expect(outcome.code).toBe(0);
    expect(pointerAtHook).toBe(first.result.revision); // the pointer is still the old bank while the store is complete
    expect(seen.revision).toBe(outcome.result.revision);
    expect(readBankRevision(db)).toBe(outcome.result.revision);
    for (const file of seen.files) expect(fs.existsSync(path.join(storeDir(audioDir, seen.revision), file))).toBe(true);
  });

  it('keeps the previous bank store and database when installing the new store fails', async () => {
    const { db, audioDir } = setup('store-failure');
    const first = await importBank(BANK, { db, audioDir });
    const beforeCards = readLiveCards(db);
    const beforeRevision = readBankRevision(db);
    const oldStore = storeDir(audioDir, beforeRevision);
    const beforeManifest = fs.readFileSync(path.join(oldStore, 'manifest.json'));
    const beforeFiles = storeFiles(audioDir, beforeRevision);
    const changed = csv(['de-AT', 'Apfelx', 'Ein Apfel.', 'Nomen']);
    let finalStore = null;

    const failed = await importBank(changed, {
      db, audioDir,
      hooks: { beforeStoreInstall({ finalStore: path }) { finalStore = path; throw new Error('simulated store install failure'); } },
    });

    expect(failed.code).toBe(1);
    expect(failed.error.message).toMatch(/simulated store install failure/);
    expect(readLiveCards(db)).toEqual(beforeCards);
    expect(readBankRevision(db)).toBe(beforeRevision);
    expect(fs.readFileSync(path.join(oldStore, 'manifest.json'))).toEqual(beforeManifest);
    expect(storeFiles(audioDir, beforeRevision)).toEqual(beforeFiles);
    for (const relativePath of beforeFiles) expect(fs.existsSync(path.join(oldStore, relativePath))).toBe(true);
    expect(fs.existsSync(finalStore)).toBe(false); // the staged store was never renamed into place
  });

  it('dry-run reports an unpublished schema without creating or migrating the database', async () => {
    const dataDir = path.join(tmpRoot, 'dry-run-unpublished');
    const bankFile = path.join(tmpRoot, 'dry-run-bank.csv');
    fs.writeFileSync(bankFile, BANK);
    fs.mkdirSync(dataDir, { recursive: true });
    const bareDb = new Database(path.join(dataDir, 'anzo.sqlite'));
    bareDb.close();
    const previousDataDir = process.env.ANZO_DATA_DIR;
    const previousDotenv = process.env.ANZO_DOTENV;
    const previousSecret = process.env.ANZO_SPELLING_AUDIO_SECRET;
    process.env.ANZO_DATA_DIR = dataDir;
    process.env.ANZO_DOTENV = '0';
    process.env.ANZO_SPELLING_AUDIO_SECRET = NAMING_KEY;
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main([bankFile, '--dry-run'])).toBe(0);
      expect(output).toHaveBeenCalledWith(expect.stringMatching(/Nothing has been published yet; the spelling-bank schema is not installed/));
      const checkDb = new Database(path.join(dataDir, 'anzo.sqlite'), { readonly: true });
      expect(checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
      checkDb.close();
    } finally {
      output.mockRestore();
      if (previousDataDir === undefined) delete process.env.ANZO_DATA_DIR;
      else process.env.ANZO_DATA_DIR = previousDataDir;
      if (previousDotenv === undefined) delete process.env.ANZO_DOTENV;
      else process.env.ANZO_DOTENV = previousDotenv;
      if (previousSecret === undefined) delete process.env.ANZO_SPELLING_AUDIO_SECRET;
      else process.env.ANZO_SPELLING_AUDIO_SECRET = previousSecret;
    }
  });

  it('fails loudly, before any write, when the bank track has no configured voice', async () => {
    const { db, audioDir, tools } = setup('no-voice');
    const outcome = await runImport({
      csvText: BANK, db, audioDir, namingKey: NAMING_KEY, voices: {}, supportedLocales: LOCALES,
      synthesizer: tools.synthesizer, encode: tools.encode, modelPath: tools.modelPath,
      log: () => {}, error: () => {},
    });
    expect(outcome.code).toBe(1);
    expect(outcome.error.message).toMatch(/no voice for track "de"/);
    expect(readLiveCards(db)).toEqual([]);
    expect(count(db, 'spelling_cards')).toBe(0);
    expect(readBankRevision(db)).toBeNull();
    expect(fs.existsSync(path.join(audioDir, 'manifest.json'))).toBe(false);
    expect(storeDirs(audioDir)).toEqual([]);
  });

  it('refuses a malformed ANZO_SPELLING_AUDIO_SECRET from .env, before it opens or creates anything', async () => {
    const dataDir = path.join(tmpRoot, 'bad-secret-data');
    const bankFile = path.join(tmpRoot, 'bad-secret-bank.csv');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(bankFile, BANK);
    const previous = { data: process.env.ANZO_DATA_DIR, dotenv: process.env.ANZO_DOTENV, secret: process.env.ANZO_SPELLING_AUDIO_SECRET };
    process.env.ANZO_DATA_DIR = dataDir;
    process.env.ANZO_DOTENV = '0';
    process.env.ANZO_SPELLING_AUDIO_SECRET = 'A'.repeat(64); // uppercase is not a byte-for-byte 64-character hex secret
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main([bankFile])).toBe(1);
      expect(error).toHaveBeenCalledWith(NAMING_KEY_REQUIRED);
      expect(output).not.toHaveBeenCalled();
      expect(fs.readdirSync(dataDir)).toEqual([]); // no database was created or migrated
    } finally {
      error.mockRestore();
      output.mockRestore();
      if (previous.data === undefined) delete process.env.ANZO_DATA_DIR;
      else process.env.ANZO_DATA_DIR = previous.data;
      if (previous.dotenv === undefined) delete process.env.ANZO_DOTENV;
      else process.env.ANZO_DOTENV = previous.dotenv;
      if (previous.secret === undefined) delete process.env.ANZO_SPELLING_AUDIO_SECRET;
      else process.env.ANZO_SPELLING_AUDIO_SECRET = previous.secret;
    }
  });

  it('refuses to publish without a clip-naming secret, and changes nothing', async () => {
    const { db, audioDir, tools } = setup('no-naming-key');
    for (const namingKey of [undefined, '', 'not-a-secret', 'A'.repeat(64), 'a'.repeat(63)]) {
      const outcome = await runImport({
        csvText: BANK, db, audioDir, namingKey, voices: VOICES, supportedLocales: LOCALES,
        synthesizer: tools.synthesizer, encode: tools.encode, modelPath: tools.modelPath,
        log: () => {}, error: () => {},
      });
      expect(outcome.code).toBe(1);
      expect(outcome.error.name).toBe('SpellingNamingKeyError');
    }
    expect(readLiveCards(db)).toEqual([]);
    expect(readBankRevision(db)).toBeNull();
    expect(storeDirs(audioDir)).toEqual([]);
    expect(tools.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(audioDir, 'manifest.json'))).toBe(false);
  });

  it('names a store\'s clips with the secret it was given, never with the public course name', async () => {
    const { db, audioDir } = setup('naming-key');
    const outcome = await importBank(BANK, { db, audioDir });
    expect(outcome.code).toBe(0);
    const man = storeManifest(audioDir, outcome.result.revision);
    expect(man.clips.de.normal.Apfel).toMatch(/^de\/[0-9a-f]{16}\.mp3$/);
    // every store file is sealed from the provenance it records: one key and source name always give the same name
    for (const [file, entry] of Object.entries(man.files)) {
      expect(entry.sourceFile).toMatch(/^de\/[0-9a-f]{16}\.mp3$/);
      expect(file).toBe(spellingClipFile(NAMING_KEY, entry.sourceFile));
      expect(file).not.toBe(entry.sourceFile);
    }
  });
});

// On an installation the developer account cannot open data/ or write audio/: the command validates the CSV and hands it
// to the same file run as `anzo` through one exact sudoers rule. These tests fake the child process; the worker itself
// refuses to run outside an installation.
describe('the installed spelling import', () => {
  const fakeSpawn = (result = { status: 0, stdout: WORKER_STARTED + 'report\n', signal: null }) => {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      return result;
    };
    return { calls, spawn };
  };

  it('runs the exact sudo worker as anzo with the CSV on stdin, never in an argument', () => {
    for (const [dryRun, tail] of [[false, ['--stdin']], [true, ['--stdin', '--dry-run']]]) {
      const { calls, spawn } = fakeSpawn();
      const out = vi.fn();
      expect(launchInstalledImport(BANK, { dryRun, spawn, namingKey: NAMING_KEY, out, error: () => {} }).code).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe('sudo');
      expect(calls[0].args).toEqual(['-n', '-u', 'anzo', '/usr/bin/node', '/opt/anzo/scripts/spelling/import.js', ...tail]);
      expect(calls[0].options.input).toBe(BANK);
      for (const arg of calls[0].args) expect(arg).not.toContain('Apfel');
      expect(calls[0].options.stdio).toEqual(['pipe', 'pipe', 'inherit']);
      expect(calls[0].options.timeout).toBe(30 * 60 * 1000);
    }
  });

  it('refuses without a usable clip-naming secret, before it spawns anything', () => {
    const { calls, spawn } = fakeSpawn();
    for (const namingKey of [undefined, '', 'not-a-secret', 'A'.repeat(64), 'a'.repeat(63)]) {
      const error = vi.fn();
      expect(launchInstalledImport(BANK, { spawn, namingKey, out: () => {}, error }).code).toBe(1);
      expect(error).toHaveBeenCalledWith(NAMING_KEY_REQUIRED);
    }
    expect(calls).toEqual([]);
  });

  it('refuses at the launcher, before the sudo dispatch, when .env carries no secret', async () => {
    const bankFile = path.join(tmpRoot, 'no-secret-bank.csv');
    fs.writeFileSync(bankFile, BANK);
    const { calls, spawn } = fakeSpawn();
    const previousSecret = process.env.ANZO_SPELLING_AUDIO_SECRET;
    delete process.env.ANZO_SPELLING_AUDIO_SECRET;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main([bankFile], { spawn, rootDir: '/opt/anzo' })).toBe(1);
      expect(calls).toEqual([]);
      expect(error).toHaveBeenCalledWith(NAMING_KEY_REQUIRED);
    } finally {
      error.mockRestore();
      if (previousSecret === undefined) delete process.env.ANZO_SPELLING_AUDIO_SECRET;
      else process.env.ANZO_SPELLING_AUDIO_SECRET = previousSecret;
    }
  });

  it('forwards what the worker reported, without its start marker', () => {
    const { spawn } = fakeSpawn({ status: 0, signal: null, stdout: `${WORKER_STARTED}3 card(s): 3 added\nbank revision: spelling-abc\n` });
    const out = vi.fn();
    expect(launchInstalledImport(BANK, { spawn, namingKey: NAMING_KEY, out, error: () => {} }).code).toBe(0);
    expect(out).toHaveBeenCalledWith('3 card(s): 3 added\nbank revision: spelling-abc\n');
  });

  it('says that nothing changed when the worker never started, and passes the spawn error on', () => {
    const failures = [
      { status: 1, signal: null, stdout: '' },
      { status: null, signal: null, stdout: '', error: new Error('sudo: a password is required') },
    ];
    for (const failure of failures) {
      const { spawn } = fakeSpawn(failure);
      const out = vi.fn();
      const error = vi.fn();
      expect(launchInstalledImport(BANK, { spawn, namingKey: NAMING_KEY, out, error }).code).toBe(1);
      expect(out).not.toHaveBeenCalled();
      expect(error.mock.calls[0][0]).toBe('Spelling import could not start as anzo; nothing was changed. Run ./scripts/install-ops.sh and retry as the developer account.');
      if (failure.error) expect(error.mock.calls[1][0]).toMatch(/sudo: a password is required/);
    }
  });

  it('says an import was interrupted, never that nothing changed, once the worker has started', () => {
    const failures = [
      { status: 1, signal: null, stdout: WORKER_STARTED },
      { status: null, signal: 'SIGTERM', stdout: WORKER_STARTED },
      { status: null, signal: null, stdout: WORKER_STARTED, error: new Error('ETIMEDOUT') },
    ];
    for (const failure of failures) {
      const { spawn } = fakeSpawn(failure);
      const error = vi.fn();
      expect(launchInstalledImport(BANK, { spawn, namingKey: NAMING_KEY, out: () => {}, error }).code).toBe(1);
      expect(error.mock.calls[0][0]).toBe('Spelling import was interrupted. Check the live bank revision before retrying.');
      expect(error.mock.calls[0][0]).not.toMatch(/nothing was changed/);
    }
  });

  it('never dispatches an invalid bank to the installed worker', async () => {
    const bankFile = path.join(tmpRoot, 'invalid-bank.csv');
    fs.writeFileSync(bankFile, csv(['xx-XX', 'Apfel', 'Ein Apfel.', 'Nomen']));
    const { calls, spawn } = fakeSpawn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main([bankFile], { spawn, rootDir: '/opt/anzo' })).toBe(1);
      expect(calls).toEqual([]);
      expect(error).toHaveBeenCalledWith('The spelling bank is invalid; nothing was changed.');
    } finally {
      error.mockRestore();
    }
  });

  it('worker mode refuses to run outside an installation, without touching a database', async () => {
    const dataDir = path.join(tmpRoot, 'worker-refused');
    const previous = { data: process.env.ANZO_DATA_DIR, dotenv: process.env.ANZO_DOTENV };
    process.env.ANZO_DATA_DIR = dataDir;
    process.env.ANZO_DOTENV = '0';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main(['--stdin'])).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/runs only as anzo from \/opt\/anzo/));
      expect(fs.existsSync(dataDir)).toBe(false);
    } finally {
      error.mockRestore();
      if (previous.data === undefined) delete process.env.ANZO_DATA_DIR;
      else process.env.ANZO_DATA_DIR = previous.data;
      if (previous.dotenv === undefined) delete process.env.ANZO_DOTENV;
      else process.env.ANZO_DOTENV = previous.dotenv;
    }
  });
});

// The two clue options are only ever accepted as one pair of paths: a usage error exits 2 before any file is opened, and
// the scratch dry run refuses an old schema instead of migrating it.
describe('the clue options of the operator command', () => {
  const usageErrors = [
    ['--clues without --review', ['bank.csv', '--clues', 'clues.jsonl']],
    ['--review without --clues', ['bank.csv', '--review', 'review.json']],
    ['--clues given twice', ['bank.csv', '--clues', 'a.jsonl', '--clues', 'b.jsonl', '--review', 'r.json']],
    ['--review given twice', ['bank.csv', '--clues', 'a.jsonl', '--review', 'r.json', '--review', 's.json']],
    ['a flag where a path belongs', ['bank.csv', '--clues', '--dry-run', '--review', 'r.json']],
    ['--review without a path at all', ['bank.csv', '--clues', 'a.jsonl', '--review']],
    ['an unknown option', ['bank.csv', '--clue', 'a.jsonl', '--review', 'r.json']],
    ['two bank files', ['a.csv', 'b.csv', '--clues', 'c.jsonl', '--review', 'r.json']],
  ];

  it('refuses a half pair, a repeated option, a flag as a path and an unknown option with exit 2', async () => {
    for (const [name, argv] of usageErrors) {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(await main(argv), name).toBe(2);
        expect(error.mock.calls.flat().join('\n'), name).toMatch(/Usage: npm run spelling:import/);
      } finally {
        error.mockRestore();
      }
    }
  });

  it('refuses a missing CSV with exit 1 instead of a usage error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const missing = path.join(tmpRoot, 'does-not-exist.csv');
      expect(await main([missing])).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain('unreadable');
    } finally {
      error.mockRestore();
    }
  });

  it('a dry run refuses a database without the clue column instead of migrating it', async () => {
    const dir = path.join(tmpRoot, 'old-schema');
    const dataDir = path.join(dir, 'data');
    const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
    const fixtureDir = path.join(dir, 'up-to-030');
    const fixture = migrationFixture(migrations, fixtureDir, (f) => parseInt(f, 10) <= 30);
    expect(fixture).toContain('031_spelling_clue.sql');
    fs.mkdirSync(dataDir, { recursive: true });
    const old = new Database(path.join(dataDir, 'anzo.sqlite'));
    runMigrations(old, fixtureDir);
    old.close();
    const bankFile = path.join(dir, 'bank.csv');
    fs.writeFileSync(bankFile, BANK);

    const previous = { data: process.env.ANZO_DATA_DIR, dotenv: process.env.ANZO_DOTENV, secret: process.env.ANZO_SPELLING_AUDIO_SECRET };
    process.env.ANZO_DATA_DIR = dataDir;
    process.env.ANZO_DOTENV = '0';
    process.env.ANZO_SPELLING_AUDIO_SECRET = NAMING_KEY;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main([bankFile, '--dry-run'])).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain('predates the clue column');
      expect(output).not.toHaveBeenCalled();
      // Nothing was migrated: the live database is still the 030 schema.
      const check = new Database(path.join(dataDir, 'anzo.sqlite'), { readonly: true });
      expect(check.prepare("SELECT name FROM pragma_table_info('spelling_cards')").pluck().all()).not.toContain('clue');
      check.close();
    } finally {
      error.mockRestore();
      output.mockRestore();
      if (previous.data === undefined) delete process.env.ANZO_DATA_DIR;
      else process.env.ANZO_DATA_DIR = previous.data;
      if (previous.dotenv === undefined) delete process.env.ANZO_DOTENV;
      else process.env.ANZO_DOTENV = previous.dotenv;
      if (previous.secret === undefined) delete process.env.ANZO_SPELLING_AUDIO_SECRET;
      else process.env.ANZO_SPELLING_AUDIO_SECRET = previous.secret;
    }
  });
});
