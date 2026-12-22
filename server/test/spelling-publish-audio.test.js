// Publishing and serving are one story: a round is pinned to a bank revision whose audio is an immutable store, and no
// ordinary command (an import, a course audio render, a restart) may silence it. These tests use the real import and
// render cores with a fake synthesizer; the HTTP app is built on the same database and audio directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import pino from 'pino';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { clipsForCards, clipsForPacks } from '../src/audio/clips.js';
import { loadAudio } from '../src/audio/manifest.js';
import { spellingClipFile } from '../src/audio/store.js';
import { loadContent } from '../src/content/loader.js';
import { openDb, openDbReadOnly, openMemoryDb, runMigrations } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { startRun } from '../src/spelling/runs.js';
import {
  applyBankPlan, bankRevision, cardForRow, planBank, readBankRevision, readLiveCards, spellingStoreDir, validateBank,
} from '../../scripts/spelling/publish.js';
import { runImport } from '../../scripts/spelling/import.js';
import { audioSnapshot, restoreAudio } from '../../scripts/jobs/content-job-lib.js';
import { buildManifest, filesOnDisk, runRender } from '../../scripts/render-audio/render.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = path.resolve(here, '../../content');
const content = loadContent({ contentDir: CONTENT_DIR });
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-publish-audio-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const HEADER = 'language,word,example_sentence,category\n';
const LOCALES = ['de-AT'];
// The clip-naming secret every import here is given (ANZO_SPELLING_AUDIO_SECRET in an installation), and a second one for
// rotation; a store's clip names are derived from it, so no test hardcodes a sealed name.
const NAMING_KEY = '5e'.repeat(32);
const OTHER_NAMING_KEY = 'a7'.repeat(32);
const VOICES = {
  de: {
    voice: 'de_DE-test-medium', speaker: null, lengthScale: 1.1, slowLengthScale: 1.6,
    carrier: { text: 'Das Wort:', kinds: ['word', 'short'] },
  },
};
const bank = (...rows) => HEADER + rows.map((r) => r.join(',')).join('\n') + (rows.length ? '\n' : '');

const BANK_A = bank(
  ['de-AT', 'Haus', 'Das Haus ist alt.', 'Nomen'],
  ['de-AT', 'Schule', 'Die Schule ist groß.', 'Nomen'],
);
const BANK_A_NEW_EXAMPLE = bank(
  ['de-AT', 'Haus', 'Das neue Haus ist groß.', 'Nomen'],
  ['de-AT', 'Schule', 'Die Schule ist groß.', 'Nomen'],
);
const BANK_WITHOUT_HAUS = bank(
  ['de-AT', 'Schule', 'Die Schule ist groß.', 'Nomen'],
);
// The same words and example sentences under another category label: a rename, not a new word.
const BANK_A_RENAMED_CATEGORY = bank(
  ['de-AT', 'Haus', 'Das Haus ist alt.', 'Substantive'],
  ['de-AT', 'Schule', 'Die Schule ist groß.', 'Substantive'],
);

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
  const tools = fakeTools();
  return { db, audioDir, tools };
}

function importBank(csvText, { db, audioDir, tools = fakeTools(), namingKey = NAMING_KEY, ...options }) {
  return runImport({
    csvText, db, audioDir, namingKey, voices: VOICES, supportedLocales: LOCALES,
    synthesizer: tools.synthesizer, encode: tools.encode, modelPath: tools.modelPath,
    log: () => {}, error: () => {}, ...options,
  });
}

function makeApp(db, audioDir) {
  const audio = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
  const config = {
    version: 'test', sessionSecret: 'x'.repeat(48), dataDir: tmpRoot, audioDir, modelsDir: tmpRoot,
    contentDir: CONTENT_DIR, clientDist: path.join(tmpRoot, 'no-dist'), loginRateLimit: 10,
  };
  return createApp({ db, content, audio, config, logger: pino({ level: 'silent' }) });
}

async function login(app, username = 'kid1') {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ username, password: username });
  expect(res.status).toBe(200);
  return agent;
}

/** An admin agent past the forced password change: Admin → Users is where an account's category selection is set. */
async function adminAgent(app) {
  const agent = await login(app, 'admin');
  expect((await agent.post('/api/auth/password').send({ current: 'admin', next: 'beheer-test-1' })).status).toBe(204);
  return agent;
}

const userId = (db, username) => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);
const progressRows = (db, id) => db.prepare(`SELECT card_id, strength, due_day FROM spelling_progress
                                            WHERE user_id = ? ORDER BY card_id`).all(id);

const runRow = (db, runId) => db.prepare('SELECT * FROM spelling_runs WHERE id = ?').get(runId);
const pinnedCards = (db, runId) => JSON.parse(runRow(db, runId).pinned_cards);
const pinnedWord = (db, runId, word) => Object.values(pinnedCards(db, runId)).find((card) => card.word === word);
const storeDir = (audioDir, revision) => spellingStoreDir(audioDir, revision);
const storeFiles = (audioDir, revision) => filesOnDisk(storeDir(audioDir, revision));
const storeManifestBytes = (audioDir, revision) => fs.readFileSync(path.join(storeDir(audioDir, revision), 'manifest.json'));

/** Copy a published store into the course root and make that store's manifest the root manifest (the pre-upgrade shape). */
function rootBank(audioDir, revision) {
  const manifest = JSON.parse(storeManifestBytes(audioDir, revision));
  for (const file of Object.keys(manifest.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(audioDir, file)), { recursive: true });
    fs.copyFileSync(path.join(storeDir(audioDir, revision), file), path.join(audioDir, file));
  }
  fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

/** Call `after` right after a matching statement returns its rows, while that read (and its snapshot) is still open. */
function afterFirstRead(db, needle, after) {
  let fired = false;
  const wrap = (statement) => new Proxy(statement, {
    get(target, prop) {
      if (prop === 'all') {
        return (...args) => {
          const rows = target.all(...args);
          if (!fired) {
            fired = true;
            after();
          }
          return rows;
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => (needle.test(sql) ? wrap(target.prepare(sql)) : target.prepare(sql));
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const MIGRATIONS = path.resolve(here, '../src/db/migrations');

/** A database of the pre-025 shape: spelling_runs has no pinned_cards column yet. */
function pre025Db() {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'migrations-'));
  // An old database: no pinned_cards column yet, but the prompt secret (029) and the card's clue column (031) it gains
  // later are additions the publisher's card projection reads; they say nothing about the legacy run this fixtures.
  const kept = (f) => parseInt(f, 10) < 25 || parseInt(f, 10) === 29 || parseInt(f, 10) === 31;
  for (const name of fs.readdirSync(MIGRATIONS).filter(kept).sort()) {
    fs.copyFileSync(path.join(MIGRATIONS, name), path.join(dir, name));
  }
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, dir);
  seedUsers(db);
  return db;
}

/** Walk every prompt of a pinned round by answering from the run's pinned card text, returning the clip URLs it served. */
async function finishPinnedRound(kid, db, runId) {
  const row = runRow(db, runId);
  const ids = JSON.parse(row.card_ids);
  const pinned = JSON.parse(row.pinned_cards);
  const served = [];
  let state = (await kid.get(`/api/spelling/runs/${runId}`)).body;
  for (const id of ids) {
    expect(state.current).not.toBeNull();
    if (state.current.sentence) served.push(state.current.sentence);
    served.push(state.current.word);
    const answered = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: state.current.promptId, answer: pinned[id].word });
    expect(answered.status).toBe(200);
    state = answered.body.state;
  }
  expect(state.current).toBeNull();
  const completed = await kid.post(`/api/spelling/runs/${runId}/complete`);
  expect(completed.status).toBe(200);
  expect(completed.body.result.outcome).toBe('completed');
  return served;
}

describe('spelling publication and serving', () => {
  it('renders courses when the database has no spelling schema yet', () => {
    const audio = loadAudio({ audioDir: tmpRoot, contentDir: CONTENT_DIR, content: { packs: new Map() } });
    const preMigrationDb = {
      prepare() {
        return {
          get: () => undefined,
          all: () => { throw new Error('spelling_runs must not be queried before its schema exists'); },
        };
      },
    };
    expect(audio.legacyAudioFiles(preMigrationDb)).toEqual(new Set());
  });

  it('keeps a pinned round playable after a re-publish and after a server restart', async () => {
    const { db, audioDir } = setup('pinned-restart');
    const first = await importBank(BANK_A, { db, audioDir });
    expect(first.code).toBe(0);
    const oldRevision = first.result.revision;

    const app1 = makeApp(db, audioDir);
    const kid1 = await login(app1);
    const started = await kid1.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const prompt = started.body.state.current;
    for (const pair of [prompt.word, prompt.sentence]) {
      expect(pair.audio).toMatch(new RegExp(`^/audio/spelling/${oldRevision}/de/[0-9a-f]{16}\\.mp3$`));
      expect((await kid1.get(pair.audio)).status).toBe(200);
      expect((await kid1.get(pair.audioSlow)).status).toBe(200);
    }

    // Same word, changed example: a new revision and a new store, while the old store stays exactly as it was.
    const second = await importBank(BANK_A_NEW_EXAMPLE, { db, audioDir });
    expect(second.code).toBe(0);
    expect(second.result.revision).not.toBe(oldRevision);
    expect(readBankRevision(db)).toBe(second.result.revision);
    expect(fs.existsSync(path.join(storeDir(audioDir, oldRevision), 'manifest.json'))).toBe(true);

    // The running server (no reload) still serves the pinned round's own clips.
    let state = (await kid1.get(`/api/spelling/runs/${runId}`)).body;
    expect(state.current.word).toEqual(prompt.word);
    expect(state.current.sentence).toEqual(prompt.sentence);
    for (const pair of [state.current.word, state.current.sentence]) {
      expect((await kid1.get(pair.audio)).status).toBe(200);
      expect((await kid1.get(pair.audioSlow)).status).toBe(200);
    }

    // A restart builds a new audio lookup from disk; the pinned revision still resolves every clip.
    const app2 = makeApp(db, audioDir);
    const kid2 = await login(app2);
    state = (await kid2.get(`/api/spelling/runs/${runId}`)).body;
    expect(state.current.word).toEqual(prompt.word);
    expect(state.current.sentence).toEqual(prompt.sentence);
    for (const pair of [state.current.word, state.current.sentence]) {
      expect((await kid2.get(pair.audio)).status).toBe(200);
      expect((await kid2.get(pair.audioSlow)).status).toBe(200);
    }

    const served = await finishPinnedRound(kid2, db, runId);
    for (const pair of served) {
      expect((await kid2.get(pair.audio)).status).toBe(200);
      expect((await kid2.get(pair.audioSlow)).status).toBe(200);
    }
  });

  it('preserves a pre-upgrade open round across a course render and restart', async () => {
    const { db, audioDir, tools } = setup('legacy-round');
    const imported = await importBank(BANK_A, { db, audioDir, tools });
    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    const legacyRevision = `sha1:${'a'.repeat(40)}`;
    db.prepare('UPDATE spelling_runs SET bank_revision = ? WHERE id = ?').run(legacyRevision, runId);

    const publishedManifest = JSON.parse(storeManifestBytes(audioDir, imported.result.revision));
    fs.mkdirSync(audioDir, { recursive: true });
    for (const file of Object.keys(publishedManifest.files)) {
      fs.mkdirSync(path.dirname(path.join(audioDir, file)), { recursive: true });
      fs.copyFileSync(path.join(storeDir(audioDir, imported.result.revision), file), path.join(audioDir, file));
    }
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify(publishedManifest));
    const legacyRootFiles = [
      publishedManifest.clips.de.normal.Haus, publishedManifest.clips.de.slow.Haus,
      publishedManifest.clips.de.normal['Das Haus ist alt.'], publishedManifest.clips.de.slow['Das Haus ist alt.'],
    ];
    const unrelatedOrphan = 'de/ffffffffffffffff.mp3';
    fs.writeFileSync(path.join(audioDir, unrelatedOrphan), 'orphan');
    const courseClips = clipsForPacks([{
      target: 'de', units: [{ vocabulary: [{ id: 'v-1', target: 'Hallo' }], sentences: [], lessons: [], texts: [] }],
    }], VOICES);
    const before = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
    const preserveFiles = before.legacyAudioFiles(db);
    expect(legacyRootFiles.every((file) => preserveFiles.has(file))).toBe(true);
    const rendered = await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles });
    expect(rendered.deleted).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(audioDir, unrelatedOrphan))).toBe(false);

    const secondOrphan = 'de/eeeeeeeeeeeeeeee.mp3';
    fs.writeFileSync(path.join(audioDir, secondOrphan), 'orphan');
    const afterFirstRender = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
    const repeatedPreserveFiles = afterFirstRender.legacyAudioFiles(db);
    expect(legacyRootFiles.every((file) => repeatedPreserveFiles.has(file))).toBe(true);
    await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles: repeatedPreserveFiles });
    expect(fs.existsSync(path.join(audioDir, secondOrphan))).toBe(false);
    for (const file of legacyRootFiles) {
      expect(fs.existsSync(path.join(audioDir, file))).toBe(true);
      expect((await kid.get(`/audio/${file}`)).status).toBe(200);
    }
    // The course manifest kept the legacy text→file lookups in their own map, so a restarted lookup still resolves the
    // old URLs while the course path never consults them.
    const keptManifest = JSON.parse(fs.readFileSync(path.join(audioDir, 'manifest.json'), 'utf8'));
    expect(keptManifest.legacyClips.de.normal.Haus).toBe(publishedManifest.clips.de.normal.Haus);
    expect(keptManifest.legacyClips.de.slow['Das Haus ist alt.']).toBe(publishedManifest.clips.de.slow['Das Haus ist alt.']);

    const restarted = makeApp(db, audioDir);
    const resumed = await login(restarted);
    const state = (await resumed.get(`/api/spelling/runs/${runId}`)).body;
    expect(state.current).not.toBeNull();
    expect((await resumed.get(state.current.word.audio)).status).toBe(200);
    expect((await resumed.get(state.current.word.audioSlow)).status).toBe(200);
    const served = await finishPinnedRound(resumed, db, runId);
    for (const pair of served) {
      expect((await resumed.get(pair.audio)).status).toBe(200);
      expect((await resumed.get(pair.audioSlow)).status).toBe(200);
    }
  });

  it('lets an open round finish after its word is removed from the bank', async () => {
    const { db, audioDir } = setup('removed-word');
    await importBank(BANK_A, { db, audioDir });
    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    expect(pinnedWord(db, runId, 'Haus')).toMatchObject({ word: 'Haus', exampleSentence: 'Das Haus ist alt.' });

    const dropped = await importBank(BANK_WITHOUT_HAUS, { db, audioDir });
    expect(dropped.code).toBe(0);
    expect(readLiveCards(db).map((c) => c.word)).toEqual(['Schule']);
    expect(readBankRevision(db)).toBe(dropped.result.revision);

    // The archived word is still pinned to the open round, with its old clip, and the round completes.
    const served = await finishPinnedRound(kid, db, runId);
    for (const pair of served) {
      expect((await kid.get(pair.audio)).status).toBe(200);
      expect((await kid.get(pair.audioSlow)).status).toBe(200);
    }
    expect(pinnedWord(db, runId, 'Haus').word).toBe('Haus');
  });

  it('serves a successful import immediately, without an operator restart or reload', async () => {
    const { db, audioDir } = setup('live-import');
    // The server is already running before the first bank exists.
    const app = makeApp(db, audioDir);
    const kid = await login(app);
    expect((await kid.get('/api/spelling/summary')).body.reason).toBe('no_bank');

    const imported = await importBank(BANK_A, { db, audioDir });
    expect(imported.code).toBe(0);
    const summary = await kid.get('/api/spelling/summary');
    expect(summary.body).toMatchObject({ bank: { published: true, words: 2 }, canStart: true, reason: null });
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const prompt = started.body.state.current;
    for (const pair of [prompt.word, prompt.sentence]) {
      expect(pair.audio).toMatch(new RegExp(`^/audio/spelling/${imported.result.revision}/de/`));
      expect((await kid.get(pair.audio)).status).toBe(200);
      expect((await kid.get(pair.audioSlow)).status).toBe(200);
    }
  });

  it('lets two interleaved publishes leave one coherent, serveable bank', async () => {
    const { db, audioDir, tools } = setup('interleaved');
    const base = await importBank(BANK_A, { db, audioDir, tools });
    const baseRevision = base.result.revision;
    const withBirne = bank(
      ['de-AT', 'Haus', 'Das Haus ist alt.', 'Nomen'],
      ['de-AT', 'Schule', 'Die Schule ist groß.', 'Nomen'],
      ['de-AT', 'Birne', 'Die Birne ist süß.', 'Nomen'],
    );
    const withStrasse = bank(
      ['de-AT', 'Haus', 'Das Haus ist alt.', 'Nomen'],
      ['de-AT', 'Schule', 'Die Schule ist groß.', 'Nomen'],
      ['de-AT', 'Straße', 'Die Straße ist lang.', 'Nomen'],
    );

    // Both imports read the same live bank and then render at the same time; only the later pointer commit decides.
    let rendering = 0;
    let release;
    const bothRendering = new Promise((resolve) => { release = resolve; });
    const render = async (options) => {
      rendering += 1;
      if (rendering === 2) release();
      await bothRendering;
      return runRender(options);
    };
    const shared = { db, audioDir, namingKey: NAMING_KEY, voices: VOICES, synthesizer: tools.synthesizer, encode: tools.encode,
      modelPath: tools.modelPath, render, log: () => {}, error: () => {} };
    const [birne, strasse] = await Promise.all([
      runImport({ ...shared, csvText: withBirne }),
      runImport({ ...shared, csvText: withStrasse }),
    ]);

    expect([birne.code, strasse.code].sort()).toEqual([0, 1]);
    const winner = [birne, strasse].find((outcome) => outcome.code === 0);
    expect(readBankRevision(db)).toBe(winner.result.revision);
    expect(fs.existsSync(path.join(storeDir(audioDir, winner.result.revision), 'manifest.json'))).toBe(true);
    // The committed bank is one coherent bank, not a mixture of both snapshots, and its store is complete.
    const words = readLiveCards(db).map((card) => card.word);
    expect(words).toHaveLength(3);
    expect(words.filter((word) => ['Birne', 'Straße'].includes(word))).toHaveLength(1);
    expect(readBankRevision(db)).not.toBe(baseRevision);
    for (const file of storeFiles(audioDir, readBankRevision(db))) {
      expect(fs.existsSync(path.join(storeDir(audioDir, readBankRevision(db)), file))).toBe(true);
    }

    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const served = await finishPinnedRound(kid, db, started.body.state.run.id);
    for (const pair of served) {
      expect((await kid.get(pair.audio)).status).toBe(200);
      expect((await kid.get(pair.audioSlow)).status).toBe(200);
    }
  });

  it('keeps spelling clips resolvable when the documented course audio render runs', async () => {
    const { db, audioDir, tools } = setup('course-render');
    const imported = await importBank(BANK_A, { db, audioDir, tools });
    const revision = imported.result.revision;
    const beforeManifest = storeManifestBytes(audioDir, revision);
    const beforeFiles = storeFiles(audioDir, revision);

    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;

    // The course render's own clip list (a tiny pack) and an orphan from an earlier render: the renderer deletes only
    // the course directories it owns, never audio/spelling/<revision>.
    const courseClips = clipsForPacks([{
      target: 'de',
      units: [{ vocabulary: [{ id: 'v-1', target: 'Hallo' }, { id: 'v-2', target: 'Tschüss' }], sentences: [], lessons: [], texts: [] }],
    }], VOICES);
    fs.mkdirSync(path.join(audioDir, 'de'), { recursive: true });
    fs.writeFileSync(path.join(audioDir, 'de', '0123456789abcdef.mp3'), 'orphan');
    const course = await runRender({
      clips: courseClips, voices: VOICES, audioDir,
      synthesizer: tools.synthesizer, encode: tools.encode, modelPath: tools.modelPath,
    });
    expect(course.failed).toEqual([]);
    expect(course.deleted).toBe(1);
    expect(fs.existsSync(path.join(audioDir, 'de', '0123456789abcdef.mp3'))).toBe(false);
    // The course manifest never lists the bank, and the bank's immutable store is byte-for-byte untouched.
    const courseManifest = JSON.parse(fs.readFileSync(path.join(audioDir, 'manifest.json'), 'utf8'));
    expect(courseManifest.clips.de.normal.Haus).toBeUndefined();
    expect(storeManifestBytes(audioDir, revision)).toEqual(beforeManifest);
    expect(storeFiles(audioDir, revision)).toEqual(beforeFiles);
    for (const file of beforeFiles) expect(fs.existsSync(path.join(storeDir(audioDir, revision), file))).toBe(true);

    const served = await finishPinnedRound(kid, db, runId);
    for (const pair of served) {
      expect((await kid.get(pair.audio)).status).toBe(200);
      expect((await kid.get(pair.audioSlow)).status).toBe(200);
    }
  });

  it('leaves the previous bank exactly as serveable after a failed publish', async () => {
    const { db, audioDir } = setup('failed-publish');
    const first = await importBank(BANK_A, { db, audioDir });
    const oldRevision = first.result.revision;
    const oldManifest = storeManifestBytes(audioDir, oldRevision);
    const oldFiles = storeFiles(audioDir, oldRevision);
    const app1 = makeApp(db, audioDir);
    const kid1 = await login(app1);
    const started = await kid1.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    const beforeState = (await kid1.get(`/api/spelling/runs/${runId}`)).body;

    const failed = await importBank(BANK_A_NEW_EXAMPLE, {
      db, audioDir,
      hooks: { beforeCommit() { throw new Error('simulated publish failure'); } },
    });
    expect(failed.code).toBe(1);
    expect(readBankRevision(db)).toBe(oldRevision);
    expect(readLiveCards(db).map((card) => [card.word, card.example_sentence]).sort()).toEqual([
      ['Haus', 'Das Haus ist alt.'], ['Schule', 'Die Schule ist groß.'],
    ]);
    expect(storeManifestBytes(audioDir, oldRevision)).toEqual(oldManifest);
    expect(storeFiles(audioDir, oldRevision)).toEqual(oldFiles);

    // The open round on the still-running server is exactly as it was, every clip still playable.
    expect((await kid1.get(`/api/spelling/runs/${runId}`)).body).toEqual(beforeState);
    for (const pair of [beforeState.current.word, beforeState.current.sentence]) {
      expect((await kid1.get(pair.audio)).status).toBe(200);
      expect((await kid1.get(pair.audioSlow)).status).toBe(200);
    }
    // A fresh round (and a fresh server) still pins the old bank and hears the same old example.
    const app2 = makeApp(db, audioDir);
    const kid2 = await login(app2, 'kid2');
    const fresh = await kid2.post('/api/spelling/runs');
    expect(fresh.status).toBe(201);
    expect(pinnedWord(db, fresh.body.state.run.id, 'Haus').exampleSentence).toBe('Das Haus ist alt.');
    const served = await finishPinnedRound(kid2, db, fresh.body.state.run.id);
    for (const pair of served) {
      expect((await kid2.get(pair.audio)).status).toBe(200);
      expect((await kid2.get(pair.audioSlow)).status).toBe(200);
    }
  });
  it('starts read-only with a legacy round and its audio, without writing anything into audio/', async () => {
    const { db, audioDir } = setup('readonly-startup');
    const imported = await importBank(BANK_A, { db, audioDir });
    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    rootBank(audioDir, imported.result.revision);
    db.prepare('UPDATE spelling_runs SET bank_revision = ? WHERE id = ?').run(`sha1:${'c'.repeat(40)}`, runId);
    fs.rmSync(path.join(audioDir, 'spelling'), { recursive: true, force: true });
    fs.chmodSync(audioDir, 0o555);
    try {
      const restarted = makeApp(db, audioDir);
      const resumed = await login(restarted);
      const state = (await resumed.get(`/api/spelling/runs/${runId}`)).body;
      expect(state.current).not.toBeNull();
      expect((await resumed.get(state.current.word.audio)).status).toBe(200);
      expect((await resumed.get(state.current.word.audioSlow)).status).toBe(200);
      expect(fs.existsSync(path.join(audioDir, 'spelling'))).toBe(false);
    } finally {
      fs.chmodSync(audioDir, 0o755);
    }
  });

  it('keeps a live bank that has no store playable through a course render even without an open round', async () => {
    const { db, audioDir, tools } = setup('legacy-live-no-round');
    const imported = await importBank(BANK_A, { db, audioDir, tools });
    const manifest = rootBank(audioDir, imported.result.revision);
    fs.rmSync(path.join(audioDir, 'spelling'), { recursive: true, force: true });
    const legacyRootFiles = [manifest.clips.de.normal.Haus, manifest.clips.de.slow.Haus,
      manifest.clips.de.normal['Das Haus ist alt.'], manifest.clips.de.slow['Das Haus ist alt.']];
    const courseClips = clipsForPacks([{
      target: 'de', units: [{ vocabulary: [{ id: 'v-1', target: 'Hallo' }], sentences: [], lessons: [], texts: [] }],
    }], VOICES);
    const before = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
    const preserveFiles = before.legacyAudioFiles(db);
    expect(legacyRootFiles.every((file) => preserveFiles.has(file))).toBe(true);
    await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles });

    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const prompt = started.body.state.current;
    for (const pair of [prompt.word, prompt.sentence]) {
      expect(pair.audio).toMatch(/^\/audio\/de\//);
      expect((await kid.get(pair.audio)).status).toBe(200);
      expect((await kid.get(pair.audioSlow)).status).toBe(200);
    }
    const restarted = makeApp(db, audioDir);
    const resumed = await login(restarted);
    const state = (await resumed.get(`/api/spelling/runs/${started.body.state.run.id}`)).body;
    expect((await resumed.get(state.current.word.audio)).status).toBe(200);
  });

  it('keeps an open run\'s legacy clips when an import commits between the preservation reads', async () => {
    const dataDir = path.join(tmpRoot, 'snapshot-race-data');
    const audioDir = path.join(tmpRoot, 'snapshot-race-audio');
    const writer = openDb(dataDir);
    const prep = openDb(path.join(tmpRoot, 'snapshot-race-prep'));
    const tools = fakeTools();
    try {
      runMigrations(writer);
      seedUsers(writer);
      const old = await importBank(BANK_A, { db: writer, audioDir, tools });
      const oldManifest = rootBank(audioDir, old.result.revision);
      fs.rmSync(path.join(audioDir, 'spelling'), { recursive: true, force: true });
      const legacyFiles = ['Haus', 'Das Haus ist alt.'].flatMap((text) =>
        [oldManifest.clips.de.normal[text], oldManifest.clips.de.slow[text]]);

      // The next bank is prepared in its own database and installs its immutable store; the live database still points
      // at the old, store-less bank until the callback below commits it.
      runMigrations(prep);
      seedUsers(prep);
      await importBank(BANK_A, { db: prep, audioDir: path.join(tmpRoot, 'snapshot-race-prep-audio'), tools });
      const nextBank = bank(['de-AT', 'Berg', 'Der Berg ist hoch.', 'Nomen']);
      const next = await importBank(nextBank, { db: prep, audioDir, tools });
      expect(next.code).toBe(0);
      expect(fs.existsSync(path.join(storeDir(audioDir, next.result.revision), 'manifest.json'))).toBe(true);

      const cards = validateBank(nextBank, LOCALES).map((row) => cardForRow(row));
      // the same sealed names the import computes: the public course names are not what a store holds
      const cardClips = clipsForCards(cards, VOICES).map((clip) => ({ ...clip, file: spellingClipFile(NAMING_KEY, clip.file) }));
      const plan = planBank(cards, readLiveCards(writer));
      plan.revision = bankRevision(plan.cards, cardClips);
      plan.clips = cardClips;
      expect(plan.revision).toBe(next.result.revision);

      const reader = openDbReadOnly(dataDir);
      let interleaved = false;
      const racing = afterFirstRead(reader, /FROM spelling_runs\b/, () => {
        // A child opens a round on the old bank while the first (open-run) read still holds its snapshot...
        startRun(writer, writer.prepare("SELECT id FROM users WHERE username = 'kid1'").pluck().get());
        // ...and an import commits the new bank and its already-installed store before the next preservation read.
        expect(applyBankPlan(writer, plan)).toBe(next.result.revision);
        interleaved = true;
      });
      try {
        const before = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
        const preserveFiles = before.legacyAudioFiles(racing);
        expect(interleaved).toBe(true);
        expect(legacyFiles.every((file) => preserveFiles.has(file))).toBe(true);

        // The ordinary course render and its prune run after the interleaving: the old round's clips must survive.
        const courseClips = clipsForPacks([{
          target: 'de', units: [{ vocabulary: [{ id: 'v-1', target: 'Hallo' }], sentences: [], lessons: [], texts: [] }],
        }], VOICES);
        await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
          encode: tools.encode, modelPath: tools.modelPath, preserveFiles });
        for (const file of legacyFiles) expect(fs.existsSync(path.join(audioDir, file))).toBe(true);

        const restarted = makeApp(writer, audioDir);
        const kid = await login(restarted);
        const runId = writer.prepare('SELECT id FROM spelling_runs WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1').pluck().get();
        const state = (await kid.get(`/api/spelling/runs/${runId}`)).body;
        expect(state.current).not.toBeNull();
        expect((await kid.get(state.current.word.audio)).status).toBe(200);
        expect((await kid.get(state.current.word.audioSlow)).status).toBe(200);
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
      prep.close();
    }
  });

  it('keeps a same-word legacy take for spelling without letting it win the course key', async () => {
    const audioDir = path.join(tmpRoot, 'same-word-voice');
    const contentDir = path.join(tmpRoot, 'same-word-voice-content');
    fs.mkdirSync(contentDir, { recursive: true });
    fs.writeFileSync(path.join(contentDir, 'voices.json'), JSON.stringify(VOICES));
    const pack = {
      id: 'de-same-word', target: 'de',
      units: [{ vocabulary: [{ id: 'v-1', target: 'Haus' }], sentences: [], lessons: [], texts: [] }],
    };
    const courseClips = clipsForPacks([pack], VOICES);
    const expectedNormal = courseClips.find((c) => c.text === 'Haus' && c.speed === 'normal');
    const expectedSlow = courseClips.find((c) => c.text === 'Haus' && c.speed === 'slow');
    const oldNormal = 'de/aaaaaaaaaaaaaaaa.mp3';
    const oldSlow = 'de/bbbbbbbbbbbbbbbb.mp3';
    fs.mkdirSync(path.join(audioDir, 'de'), { recursive: true });
    fs.writeFileSync(path.join(audioDir, oldNormal), 'old normal take');
    fs.writeFileSync(path.join(audioDir, oldSlow), 'old slow take');
    const previous = buildManifest([
      { file: oldNormal, track: 'de', speed: 'normal', text: 'Haus' },
      { file: oldSlow, track: 'de', speed: 'slow', text: 'Haus' },
    ], VOICES, { [oldNormal]: { bytes: 15 }, [oldSlow]: { bytes: 13 } });
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify(previous));

    const tools = fakeTools();
    await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles: new Set([oldNormal, oldSlow]) });
    const kept = JSON.parse(fs.readFileSync(path.join(audioDir, 'manifest.json'), 'utf8'));
    expect(kept.clips.de.normal.Haus).toBe(expectedNormal.file);
    expect(kept.clips.de.slow.Haus).toBe(expectedSlow.file);
    expect(kept.legacyClips.de.normal.Haus).toBe(oldNormal);
    expect(kept.legacyClips.de.slow.Haus).toBe(oldSlow);

    const audio = loadAudio({
      audioDir, contentDir, content: { packs: new Map([[pack.id, { pack, target: 'de' }]]) }, logger: pino({ level: 'silent' }),
    });
    expect(audio.url('de', 'normal', 'Haus')).toBe(`/audio/${expectedNormal.file}`);
    expect(audio.url('de', 'slow', 'Haus')).toBe(`/audio/${expectedSlow.file}`);
    expect(audio.missing).toBe(0);
    const legacyRevision = `sha1:${'d'.repeat(40)}`;
    expect(audio.spellingBoth(legacyRevision, 'de', 'Haus')).toEqual({ audio: `/audio/${oldNormal}`, audioSlow: `/audio/${oldSlow}` });
  });

  it('reports a course clip that resolves to another take as missing', () => {
    const audioDir = path.join(tmpRoot, 'stale-take');
    const contentDir = path.join(tmpRoot, 'stale-take-content');
    fs.mkdirSync(contentDir, { recursive: true });
    fs.writeFileSync(path.join(contentDir, 'voices.json'), JSON.stringify(VOICES));
    const pack = {
      id: 'de-stale-take', target: 'de',
      units: [{ vocabulary: [{ id: 'v-1', target: 'Haus' }], sentences: [], lessons: [], texts: [] }],
    };
    const courseClips = clipsForPacks([pack], VOICES);
    const expectedNormal = courseClips.find((c) => c.text === 'Haus' && c.speed === 'normal');
    const expectedSlow = courseClips.find((c) => c.text === 'Haus' && c.speed === 'slow');
    const stale = 'de/cccccccccccccccc.mp3';
    const clips = { de: { normal: {}, slow: {} } };
    for (const c of courseClips) clips[c.track][c.speed][c.text] = c.file;
    clips.de.normal.Haus = stale;
    fs.mkdirSync(path.join(audioDir, 'de'), { recursive: true });
    for (const file of [...courseClips.map((c) => c.file), stale]) fs.writeFileSync(path.join(audioDir, file), 'take');
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify({
      clips,
      files: Object.fromEntries([...courseClips.map((c) => [c.file, null]), [stale, null]]),
    }));
    const audio = loadAudio({
      audioDir, contentDir, content: { packs: new Map([[pack.id, { pack, target: 'de' }]]) }, logger: pino({ level: 'silent' }),
    });
    expect(audio.url('de', 'normal', 'Haus')).toBe(`/audio/${stale}`);
    expect(audio.url('de', 'slow', 'Haus')).toBe(`/audio/${expectedSlow.file}`);
    expect(audio.missing).toBe(1);
  });

  it('preserves a pre-025 legacy round (no pinned_cards column) across a course render', async () => {
    const db = pre025Db();
    const audioDir = path.join(tmpRoot, 'pre025-round');
    const tools = fakeTools();
    const imported = await importBank(BANK_A, { db, audioDir, tools });
    const manifest = rootBank(audioDir, imported.result.revision);
    const legacyRootFiles = [manifest.clips.de.normal.Haus, manifest.clips.de.slow.Haus,
      manifest.clips.de.normal['Das Haus ist alt.'], manifest.clips.de.slow['Das Haus ist alt.']];
    const cards = readLiveCards(db);
    const kidId = db.prepare("SELECT id FROM users WHERE username = 'kid1'").pluck().get();
    const runId = db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, started_at, prompt_secret)
                              VALUES (?, ?, ?, ?, ?)`)
      .run(kidId, `sha1:${'b'.repeat(40)}`, JSON.stringify(cards.map((c) => c.card_id)), new Date().toISOString(),
        'c'.repeat(64)).lastInsertRowid;

    const courseClips = clipsForPacks([{
      target: 'de', units: [{ vocabulary: [{ id: 'v-1', target: 'Hallo' }], sentences: [], lessons: [], texts: [] }],
    }], VOICES);
    const before = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
    const preserveFiles = before.legacyAudioFiles(db);
    expect(legacyRootFiles.every((file) => preserveFiles.has(file))).toBe(true);
    await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles });
    for (const file of legacyRootFiles) expect(fs.existsSync(path.join(audioDir, file))).toBe(true);
    expect(fs.existsSync(path.join(storeDir(audioDir, imported.result.revision), 'manifest.json'))).toBe(true);

    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const state = (await kid.get(`/api/spelling/runs/${runId}`)).body;
    expect(state.current).not.toBeNull();
    expect((await kid.get(state.current.word.audio)).status).toBe(200);
    db.close();
  });

  it('keeps a round opened on the upgraded version before its one-time re-import through a course render', async () => {
    const { db, audioDir, tools } = setup('upgraded-round-no-store');
    const imported = await importBank(BANK_A, { db, audioDir, tools });
    const revision = imported.result.revision;
    const manifest = rootBank(audioDir, revision);
    // The old importer left the pointer and runs, but no immutable store yet.
    fs.rmSync(path.join(audioDir, 'spelling'), { recursive: true, force: true });
    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    expect(db.prepare('SELECT bank_revision FROM spelling_runs WHERE id = ?').pluck().get(runId)).toBe(revision);

    const courseClips = clipsForPacks([{
      target: 'de', units: [{ vocabulary: [{ id: 'v-1', target: 'Hallo' }], sentences: [], lessons: [], texts: [] }],
    }], VOICES);
    const before = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
    const preserveFiles = before.legacyAudioFiles(db);
    for (const file of [manifest.clips.de.normal.Haus, manifest.clips.de.slow['Das Haus ist alt.']]) {
      expect(preserveFiles.has(file)).toBe(true);
    }
    await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles });

    const restarted = makeApp(db, audioDir);
    const resumed = await login(restarted);
    const state = (await resumed.get(`/api/spelling/runs/${runId}`)).body;
    expect(state.current).not.toBeNull();
    for (const pair of [state.current.word, state.current.sentence]) {
      expect(pair.audio).toMatch(/^\/audio\/de\//);
      expect((await resumed.get(pair.audio)).status).toBe(200);
      expect((await resumed.get(pair.audioSlow)).status).toBe(200);
    }
  });

  it('repairs an installed store that does not cover the bank instead of trusting its manifest', async () => {
    const { db, audioDir, tools } = setup('incomplete-store');
    const first = await importBank(BANK_A, { db, audioDir, tools });
    const revision = first.result.revision;
    const manifest = JSON.parse(storeManifestBytes(audioDir, revision));
    const missing = manifest.clips.de.normal.Haus;
    fs.rmSync(path.join(storeDir(audioDir, revision), missing));
    const again = await importBank(BANK_A, { db, audioDir, tools });
    expect(again.code).toBe(0);
    expect(again.result.revision).toBe(revision);
    expect(fs.existsSync(path.join(storeDir(audioDir, revision), missing))).toBe(true);
    expect(JSON.parse(storeManifestBytes(audioDir, revision)).clips.de.normal.Haus).toBe(missing);
  });

  it('rolls a failed course job back without touching a spelling store published meanwhile', async () => {
    const { db, audioDir, tools } = setup('interleaved-rollback');
    fs.mkdirSync(path.join(audioDir, 'de'), { recursive: true });
    fs.writeFileSync(path.join(audioDir, 'de', 'aaaaaaaaaaaaaaaa.mp3'), 'old course clip');
    const oldManifest = JSON.stringify({ clips: { de: { normal: { Hallo: 'de/aaaaaaaaaaaaaaaa.mp3' } } }, files: { 'de/aaaaaaaaaaaaaaaa.mp3': null } });
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), oldManifest);
    const snap = audioSnapshot(audioDir);

    // A normal import commits a new spelling store while the course job is running.
    const published = await importBank(BANK_A, { db, audioDir, tools });
    expect(published.code).toBe(0);
    const revision = published.result.revision;
    const storeManifest = storeManifestBytes(audioDir, revision);
    const storeClips = storeFiles(audioDir, revision);

    // The course render made one new clip and a new manifest; then its health check failed and it rolled back.
    fs.writeFileSync(path.join(audioDir, 'de', 'bbbbbbbbbbbbbbbb.mp3'), 'new course clip');
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify({ clips: { de: { normal: { Hallo: 'de/bbbbbbbbbbbbbbbb.mp3' } } }, files: {} }));
    expect(restoreAudio(audioDir, snap)).toEqual({ removed: 1 });

    expect(fs.readFileSync(path.join(audioDir, 'manifest.json'), 'utf8')).toBe(oldManifest);
    expect(fs.existsSync(path.join(audioDir, 'de', 'aaaaaaaaaaaaaaaa.mp3'))).toBe(true);
    expect(fs.existsSync(path.join(audioDir, 'de', 'bbbbbbbbbbbbbbbb.mp3'))).toBe(false);
    // The spelling publication is untouched: its store manifest and every clip are exactly as committed.
    expect(storeManifestBytes(audioDir, revision)).toEqual(storeManifest);
    expect(storeFiles(audioDir, revision)).toEqual(storeClips);
  });

  it('publishes a new take when the same CSV is imported with a changed voice, keeping the old round on its old store', async () => {
    const { db, audioDir, tools } = setup('voice-change');
    const first = await importBank(BANK_A, { db, audioDir, tools });
    const oldRevision = first.result.revision;
    const oldManifest = storeManifestBytes(audioDir, oldRevision);
    const oldFiles = storeFiles(audioDir, oldRevision);
    const app = makeApp(db, audioDir);
    const kid = await login(app);
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    const before = (await kid.get(`/api/spelling/runs/${runId}`)).body;

    const changed = await importBank(BANK_A, { db, audioDir, tools,
      voices: { de: { ...VOICES.de, lengthScale: 1.25 } } });
    expect(changed.code).toBe(0);
    expect(changed.result.revision).not.toBe(oldRevision);
    expect(changed.result.rendered).toBeGreaterThan(0);
    expect(readBankRevision(db)).toBe(changed.result.revision);
    expect(storeManifestBytes(audioDir, oldRevision)).toEqual(oldManifest);
    expect(storeFiles(audioDir, oldRevision)).toEqual(oldFiles);
    expect(fs.existsSync(path.join(storeDir(audioDir, changed.result.revision), 'manifest.json'))).toBe(true);

    const after = (await kid.get(`/api/spelling/runs/${runId}`)).body;
    expect(after.current).toEqual(before.current);
    for (const pair of [after.current.word, after.current.sentence]) {
      expect(pair.audio).toMatch(new RegExp(`^/audio/spelling/${oldRevision}/de/`));
      expect((await kid.get(pair.audio)).status).toBe(200);
      expect((await kid.get(pair.audioSlow)).status).toBe(200);
    }
    const kid2 = await login(app, 'kid2');
    const fresh = await kid2.post('/api/spelling/runs');
    expect(fresh.status).toBe(201);
    expect(fresh.body.state.current.word.audio).toMatch(new RegExp(`^/audio/spelling/${changed.result.revision}/de/`));
  });

  it('gives two accepted CSVs that the old NUL digest aliased different revisions and stores', async () => {
    const { db, audioDir, tools } = setup('ambiguous-revision');
    const firstCsv = bank(['de-AT', 'Heute', 'Heute\u0000Morgen.', 'Nomen']);
    const secondCsv = bank(['de-AT', 'Heute', 'Heute', 'Morgen.\u0000Nomen']);
    const first = await importBank(firstCsv, { db, audioDir, tools });
    const second = await importBank(secondCsv, { db, audioDir, tools });
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(second.result.revision).not.toBe(first.result.revision);
    expect(readBankRevision(db)).toBe(second.result.revision);
    expect(fs.existsSync(path.join(storeDir(audioDir, first.result.revision), 'manifest.json'))).toBe(true);
    const manifest = JSON.parse(storeManifestBytes(audioDir, second.result.revision));
    const file = manifest.clips.de.normal.Heute;
    expect(file).toMatch(/^de\/[0-9a-f]{16}\.mp3$/);
    expect(fs.existsSync(path.join(storeDir(audioDir, second.result.revision), file))).toBe(true);
    expect(readLiveCards(db)).toEqual([expect.objectContaining({ word: 'Heute', example_sentence: 'Heute', category: 'Morgen.\u0000Nomen' })]);
  });

  it('stages only size-verified pins and rejects missing or truncated sources in dry run and for real', async () => {
    const { db, audioDir, tools } = setup('pins');
    const contentDir = path.join(tmpRoot, 'pins-content');
    fs.mkdirSync(contentDir, { recursive: true });
    const pinFile = 'de/aaaaaaaaaaaaaaaa.mp3';
    const pinStoreFile = spellingClipFile(NAMING_KEY, pinFile);
    fs.writeFileSync(path.join(contentDir, 'audio-overrides.json'), JSON.stringify({
      pins: { de: { Haus: { normal: { file: pinFile, why: 'listeners preferred it' } } } },
    }));

    const missingDry = await importBank(BANK_A, { db, audioDir, contentDir, tools, dryRun: true });
    expect(missingDry.code).toBe(1);
    expect(missingDry.error.name).toBe('SpellingRenderError');
    expect(missingDry.error.failures).toEqual([
      expect.objectContaining({ file: pinStoreFile, sourceFile: pinFile, error: 'pinned clip is missing' }),
    ]);
    expect(fs.existsSync(path.join(audioDir, 'spelling'))).toBe(false);

    const missingLive = await importBank(BANK_A, { db, audioDir, contentDir, tools });
    expect(missingLive.code).toBe(1);
    expect(missingLive.error.name).toBe('SpellingRenderError');
    expect(missingLive.error.failures).toEqual([
      expect.objectContaining({ file: pinStoreFile, sourceFile: pinFile, error: 'pinned clip is missing (restore it from a backup, or remove its pin)' }),
    ]);
    expect(fs.existsSync(path.join(audioDir, 'spelling'))).toBe(false);

    fs.mkdirSync(path.join(audioDir, 'de'), { recursive: true });
    fs.writeFileSync(path.join(audioDir, pinFile), 'pinned take');
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify({ files: { [pinFile]: { bytes: 100 } } }));
    const truncatedDry = await importBank(BANK_A, { db, audioDir, contentDir, tools, dryRun: true });
    expect(truncatedDry.code).toBe(1);
    expect(truncatedDry.error.name).toBe('SpellingRenderError');
    expect(fs.existsSync(path.join(audioDir, 'spelling'))).toBe(false);
    const truncatedReal = await importBank(BANK_A, { db, audioDir, contentDir, tools });
    expect(truncatedReal.code).toBe(1);
    expect(truncatedReal.error.name).toBe('SpellingRenderError');
    expect(fs.existsSync(path.join(audioDir, 'spelling'))).toBe(false);

    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify({ files: { [pinFile]: { bytes: Buffer.byteLength('pinned take') } } }));
    const planned = await importBank(BANK_A, { db, audioDir, contentDir, tools, dryRun: true });
    expect(planned.code).toBe(0);
    expect(planned.result.clipsToRender.some((clip) => clip.file === pinStoreFile)).toBe(false);
    expect(fs.existsSync(path.join(audioDir, 'spelling'))).toBe(false);

    const published = await importBank(BANK_A, { db, audioDir, contentDir, tools });
    expect(published.code).toBe(0);
    expect(published.result.revision).toBe(planned.result.revision); // the dry run plans the same sealed names
    const manifest = JSON.parse(storeManifestBytes(audioDir, published.result.revision));
    expect(manifest.clips.de.normal.Haus).toBe(pinStoreFile);
    expect(manifest.files[pinStoreFile]).toMatchObject({ sourceFile: pinFile });
    expect(fs.readFileSync(path.join(storeDir(audioDir, published.result.revision), pinStoreFile), 'utf8')).toBe('pinned take');
    // the pin's course name is not a store file name: hashing the word with the public rule would not find it
    expect(pinStoreFile).not.toBe(pinFile);
  });

  // The promise under test here: what an import reports as published is playable, for every required lookup
  // (word and example sentence, normal and slow), and a half-written file is never mistaken for a finished one.
  describe('fail-closed publication and atomic repair', () => {
    it('publishes a word whose normal and slow takes are one file, keeping both lookups playable', async () => {
      const { db, audioDir } = setup('same-file-speeds');
      // identical length scales: the normal and the slow take of each text come out as one physical clip
      const voices = { de: { ...VOICES.de, slowLengthScale: VOICES.de.lengthScale } };

      const dry = await importBank(BANK_A, { db, audioDir, voices, dryRun: true });
      expect(dry.code).toBe(0);
      expect(dry.result.clipsToRender).toHaveLength(4); // one file per text, not one per lookup

      const first = await importBank(BANK_A, { db, audioDir, voices });
      expect(first.code).toBe(0);
      const revision = first.result.revision;
      const manifest = JSON.parse(storeManifestBytes(audioDir, revision));
      for (const [word, sentence] of [['Haus', 'Das Haus ist alt.'], ['Schule', 'Die Schule ist groß.']]) {
        expect(manifest.clips.de.normal[word]).toBe(manifest.clips.de.slow[word]);
        expect(manifest.clips.de.normal[sentence]).toBe(manifest.clips.de.slow[sentence]);
        for (const file of [manifest.clips.de.normal[word], manifest.clips.de.normal[sentence]]) {
          expect(fs.statSync(path.join(storeDir(audioDir, revision), file)).size).toBeGreaterThan(0);
        }
      }

      const app = makeApp(db, audioDir);
      const kid = await login(app);
      const started = await kid.post('/api/spelling/runs');
      expect(started.status).toBe(201);
      const prompt = started.body.state.current;
      expect(prompt.word.audio).toMatch(new RegExp(`^/audio/spelling/${revision}/de/[0-9a-f]{16}\\.mp3$`));
      expect(prompt.word.audio).toBe(prompt.word.audioSlow);
      expect(prompt.sentence.audio).toBe(prompt.sentence.audioSlow);
      for (const pair of [prompt.word, prompt.sentence]) expect((await kid.get(pair.audio)).status).toBe(200);
    });

    it('refuses to publish when a required lookup does not resolve, naming the word and speed', async () => {
      const { db, audioDir } = setup('unresolved-lookup');
      // the same-file case: the physical render list holds one clip for the word, but both lookups are required
      const voices = { de: { ...VOICES.de, slowLengthScale: VOICES.de.lengthScale } };
      const outcome = await importBank(BANK_A, {
        db, audioDir, voices,
        hooks: {
          afterStoreInstall({ finalStore }) {
            // the store is installed but the slow lookup is not mapped: the gate must refuse, not publish around it
            const manifest = JSON.parse(fs.readFileSync(path.join(finalStore, 'manifest.json'), 'utf8'));
            delete manifest.clips.de.slow.Haus;
            fs.writeFileSync(path.join(finalStore, 'manifest.json'), JSON.stringify(manifest));
          },
        },
      });
      expect(outcome.code).toBe(1);
      expect(outcome.error.name).toBe('SpellingCoverageError');
      expect(outcome.error.message).toMatch(/Haus \(de, slow\)/);
      expect(outcome.error.unresolved).toEqual([expect.objectContaining({ track: 'de', speed: 'slow', word: 'Haus', kind: 'word' })]);
      // nothing went live: no cards, no revision pointer, no cards table write
      expect(readLiveCards(db)).toEqual([]);
      expect(readBankRevision(db)).toBeNull();
      expect(db.prepare('SELECT COUNT(*) FROM spelling_cards').pluck().get()).toBe(0);
    });

    it('treats a zero-length clip as missing: it is not served, and the next import repairs it', async () => {
      const { db, audioDir } = setup('zero-length-clip');
      const first = await importBank(BANK_A, { db, audioDir });
      const revision = first.result.revision;
      const manifest = JSON.parse(storeManifestBytes(audioDir, revision));

      const app = makeApp(db, audioDir);
      const kid = await login(app);
      const started = await kid.post('/api/spelling/runs');
      expect(started.status).toBe(201);
      const runId = started.body.state.run.id;
      const pinned = pinnedCards(db, runId);
      const currentCard = pinned[JSON.parse(runRow(db, runId).card_ids)[0]];
      const zeroed = manifest.clips.de.normal[currentCard.word];
      fs.writeFileSync(path.join(storeDir(audioDir, revision), zeroed), '');

      const broken = (await kid.get(`/api/spelling/runs/${runId}`)).body;
      expect(broken.current).toBeNull(); // a zero-length name is not a playable clip
      expect(broken.promptError).toBe('audio_missing');

      const repaired = await importBank(BANK_A, { db, audioDir });
      expect(repaired.code).toBe(0);
      expect(repaired.result.revision).toBe(revision);
      expect(fs.statSync(path.join(storeDir(audioDir, revision), zeroed)).size).toBeGreaterThan(0);

      const after = (await kid.get(`/api/spelling/runs/${runId}`)).body; // same app: the repair is served without a restart
      expect(after.current.word.audio).toBe(`/audio/spelling/${revision}/${zeroed}`);
      expect((await kid.get(after.current.word.audio)).status).toBe(200);
      expect((await kid.get(after.current.word.audioSlow)).status).toBe(200);
    });

    it('repairs non-empty truncated and unverifiable files using recorded byte sizes', async () => {
      const { db, audioDir } = setup('truncated-and-unverifiable');
      const first = await importBank(BANK_A, { db, audioDir });
      const revision = first.result.revision;
      const dir = storeDir(audioDir, revision);
      const manifestFile = path.join(dir, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const truncated = manifest.clips.de.normal.Haus;
      const truncatedPath = path.join(dir, truncated);
      const original = fs.readFileSync(truncatedPath);
      fs.truncateSync(truncatedPath, Math.max(1, original.length - 1));
      const audio = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
      expect(audio.spellingBoth(revision, 'de', 'Haus').audio).toBeNull();
      await importBank(BANK_A, { db, audioDir });
      expect(fs.readFileSync(truncatedPath)).toEqual(original);

      const repairedManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const unverified = repairedManifest.clips.de.normal.Schule;
      delete repairedManifest.files[unverified].bytes;
      fs.writeFileSync(manifestFile, JSON.stringify(repairedManifest));
      const unverifiedPath = path.join(dir, unverified);
      const expected = fs.readFileSync(unverifiedPath);
      fs.truncateSync(unverifiedPath, Math.max(1, expected.length - 1));
      await importBank(BANK_A, { db, audioDir });
      expect(fs.readFileSync(unverifiedPath)).toEqual(expected);
      expect(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).files[unverified].bytes).toBe(expected.length);
    });

    it('reports truncated and unverifiable store clips in the dry-run render plan', async () => {
      const { db, audioDir } = setup('dry-run-store-repair-plan');
      const first = await importBank(BANK_A, { db, audioDir });
      const revision = first.result.revision;
      const dir = storeDir(audioDir, revision);
      const manifestFile = path.join(dir, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const truncated = manifest.clips.de.normal.Haus;
      const truncatedPath = path.join(dir, truncated);
      fs.truncateSync(truncatedPath, 1);

      const truncatedDry = await importBank(BANK_A, { db, audioDir, dryRun: true });
      expect(truncatedDry.code).toBe(0);
      expect(truncatedDry.result.clipsToRender.map((clip) => clip.file)).toEqual([truncated]);
      const truncatedRepair = await importBank(BANK_A, { db, audioDir });
      expect(truncatedRepair.code).toBe(0);
      expect(fs.readFileSync(truncatedPath, 'utf8')).toBe('wav:Haus');

      const unverified = manifest.clips.de.normal.Schule;
      delete manifest.files[unverified].bytes;
      fs.writeFileSync(manifestFile, JSON.stringify(manifest));
      const unverifiedDry = await importBank(BANK_A, { db, audioDir, dryRun: true });
      expect(unverifiedDry.code).toBe(0);
      expect(unverifiedDry.result.clipsToRender.map((clip) => clip.file)).toEqual([unverified]);
      const unverifiedRepair = await importBank(BANK_A, { db, audioDir });
      expect(unverifiedRepair.code).toBe(0);
      expect(fs.readFileSync(path.join(dir, unverified), 'utf8')).toBe('wav:Schule');
    });

    it('refreshes a cached serving manifest after an installed-store repair', async () => {
      const { db, audioDir } = setup('cached-store-manifest-repair');
      const first = await importBank(BANK_A, { db, audioDir });
      const revision = first.result.revision;
      const manifestFile = path.join(storeDir(audioDir, revision), 'manifest.json');
      const damaged = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const expectedSlowFile = damaged.clips.de.slow.Haus;
      delete damaged.clips.de.slow.Haus;
      fs.writeFileSync(manifestFile, JSON.stringify(damaged));
      const audio = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
      expect(audio.spellingBoth(revision, 'de', 'Haus')).toEqual({ audio: expect.any(String), audioSlow: null });

      await importBank(BANK_A, { db, audioDir });
      const resolved = audio.spellingBoth(revision, 'de', 'Haus');
      expect(resolved.audio).toBe(`/audio/spelling/${revision}/${damaged.clips.de.normal.Haus}`);
      expect(resolved.audioSlow).toBe(`/audio/spelling/${revision}/${expectedSlowFile}`);
    });

    it('an interrupted repair copy leaves no truncated clip, and a retry repairs it', async () => {
      const { db, audioDir } = setup('interrupted-repair');
      const first = await importBank(BANK_A, { db, audioDir });
      const revision = first.result.revision;
      const manifest = JSON.parse(storeManifestBytes(audioDir, revision));
      const missing = manifest.clips.de.normal.Haus;
      const finalPath = path.join(storeDir(audioDir, revision), missing);
      const manifestBytes = fs.readFileSync(path.join(storeDir(audioDir, revision), 'manifest.json'));
      const beforeCards = readLiveCards(db);
      fs.rmSync(finalPath);

      const interrupted = await importBank(BANK_A, {
        db, audioDir,
        hooks: {
          copyFile(from, to) { // a repair that stops after the temporary file was created, with no bytes
            fs.copyFileSync(from, to);
            fs.truncateSync(to, 0);
            throw Object.assign(new Error('EIO: simulated interruption'), { code: 'EIO' });
          },
        },
      });
      expect(interrupted.code).toBe(1);
      expect(interrupted.error.code).toBe('EIO');
      expect(fs.existsSync(finalPath)).toBe(false); // the final name never exists with partial bytes
      const deDir = path.join(storeDir(audioDir, revision), 'de');
      for (const name of fs.readdirSync(deDir).filter((f) => f.endsWith('.mp3'))) {
        expect(fs.statSync(path.join(deDir, name)).size).toBeGreaterThan(0);
      }
      // the committed bank is untouched: same cards, same pointer, same store manifest
      expect(readLiveCards(db)).toEqual(beforeCards);
      expect(readBankRevision(db)).toBe(revision);
      expect(fs.readFileSync(path.join(storeDir(audioDir, revision), 'manifest.json'))).toEqual(manifestBytes);

      const retried = await importBank(BANK_A, { db, audioDir });
      expect(retried.code).toBe(0);
      expect(retried.result.revision).toBe(revision);
      expect(fs.readFileSync(finalPath, 'utf8')).toBe('wav:Haus');
      expect(fs.statSync(finalPath).size).toBeGreaterThan(0);
    });

    it('replaces an installed store manifest atomically, never in place', async () => {
      const { db, audioDir } = setup('manifest-replace');
      const first = await importBank(BANK_A, { db, audioDir });
      const revision = first.result.revision;
      const manifestFile = path.join(storeDir(audioDir, revision), 'manifest.json');
      const full = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const slowHaus = full.clips.de.slow.Haus;
      const stripped = JSON.parse(JSON.stringify(full));
      delete stripped.clips.de.slow.Haus;
      const strippedBytes = JSON.stringify(stripped);
      fs.writeFileSync(manifestFile, strippedBytes);

      const seen = [];
      const outcome = await importBank(BANK_A, {
        db, audioDir,
        hooks: {
          beforeManifestRename({ file, temp }) {
            seen.push({
              temp: path.basename(temp),
              planned: JSON.parse(fs.readFileSync(temp, 'utf8')),
              visible: fs.readFileSync(file, 'utf8'),
            });
          },
        },
      });
      expect(outcome.code).toBe(0);
      expect(seen).toHaveLength(1);
      // the complete new manifest exists under its temporary name before the rename...
      expect(seen[0].planned.clips.de.slow.Haus).toBe(slowHaus);
      expect(seen[0].temp).not.toBe('manifest.json');
      // ...and the visible manifest is still the previous one: replaced by a rename, not written in place
      expect(seen[0].visible).toBe(strippedBytes);
      expect(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).clips.de.slow.Haus).toBe(slowHaus);
      expect(fs.readdirSync(storeDir(audioDir, revision)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });
  });

  it('stages a pinned take from the previously committed store when a course prune removed the root copy', async () => {
    const { db, audioDir, tools } = setup('pins-previous-store');
    const contentDir = path.join(tmpRoot, 'pins-previous-store-content');
    fs.mkdirSync(contentDir, { recursive: true });
    const pinFile = 'de/bbbbbbbbbbbbbbbb.mp3';
    const pinStoreFile = spellingClipFile(NAMING_KEY, pinFile);
    fs.writeFileSync(path.join(contentDir, 'audio-overrides.json'), JSON.stringify({
      pins: { de: { Haus: { normal: { file: pinFile, why: 'listeners preferred it' } } } },
    }));
    fs.mkdirSync(path.join(audioDir, 'de'), { recursive: true });
    fs.writeFileSync(path.join(audioDir, pinFile), 'pinned take');
    // The course root manifest declares the pin's size: an import only stages a pin whose bytes it can verify.
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify({
      files: { [pinFile]: { bytes: Buffer.byteLength('pinned take') } },
    }));

    const first = await importBank(BANK_A, { db, audioDir, contentDir, tools });
    expect(first.code).toBe(0);
    const previous = first.result.revision;
    expect(fs.readFileSync(path.join(storeDir(audioDir, previous), pinStoreFile), 'utf8')).toBe('pinned take');
    // the store records where the take came from, so a later import (even under another secret) finds the pin here
    expect(JSON.parse(storeManifestBytes(audioDir, previous)).files[pinStoreFile]).toMatchObject({ sourceFile: pinFile });

    // A course prune drops the root copy and its manifest entry; the committed revision's immutable store still holds the
    // exact bytes, so the next import must find the pin there and nowhere else.
    fs.rmSync(path.join(audioDir, 'de'), { recursive: true, force: true });
    fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify({ clips: {}, files: {} }));
    const extended = bank(
      ['de-AT', 'Haus', 'Das Haus ist alt.', 'Nomen'],
      ['de-AT', 'Schule', 'Die Schule ist groß.', 'Nomen'],
      ['de-AT', 'Berg', 'Der Berg ist hoch.', 'Nomen'],
    );

    // The next import runs with another secret, so the pin must be found through the old store's recorded sourceFile,
    // not through the sealed name the old store happens to use.
    const planned = await importBank(extended, { db, audioDir, contentDir, tools, dryRun: true, namingKey: OTHER_NAMING_KEY });
    expect(planned.code).toBe(0);
    expect(planned.result.revision).not.toBe(previous);
    expect(planned.result.clipsToRender.some((clip) => clip.sourceFile === pinFile)).toBe(false);
    expect(fs.existsSync(path.join(storeDir(audioDir, planned.result.revision), 'manifest.json'))).toBe(false);

    const published = await importBank(extended, { db, audioDir, contentDir, tools, namingKey: OTHER_NAMING_KEY });
    expect(published.code).toBe(0);
    expect(published.result.revision).toBe(planned.result.revision);
    // The pinned take is copied byte for byte, never rendered afresh (the fake renderer would write "wav:…").
    const sealedPin = spellingClipFile(OTHER_NAMING_KEY, pinFile);
    expect(sealedPin).not.toBe(pinStoreFile);
    expect(fs.readFileSync(path.join(storeDir(audioDir, published.result.revision), sealedPin), 'utf8')).toBe('pinned take');
    const publishedManifest = JSON.parse(storeManifestBytes(audioDir, published.result.revision));
    expect(publishedManifest.clips.de.normal.Haus).toBe(sealedPin);
    expect(publishedManifest.files[sealedPin]).toMatchObject({ sourceFile: pinFile });
    // the older store still holds its own copy of the take under its own secret
    expect(fs.readFileSync(path.join(storeDir(audioDir, previous), pinStoreFile), 'utf8')).toBe('pinned take');
  });

  it('never names a store clip with the public course name of its text', async () => {
    const { db, audioDir } = setup('sealed-names');
    const imported = await importBank(BANK_A, { db, audioDir });
    expect(imported.code).toBe(0);
    const revision = imported.result.revision;
    const manifest = JSON.parse(storeManifestBytes(audioDir, revision));
    // what a learner could compute from the public voice, speaker, speed and a guessed word
    const publicNames = new Set(clipsForCards(validateBank(BANK_A, LOCALES).map((row) => cardForRow(row)), VOICES).map((c) => c.file));
    expect(publicNames.size).toBeGreaterThan(0);
    for (const [file, entry] of Object.entries(manifest.files)) {
      expect(publicNames.has(file)).toBe(false);
      expect(entry.sourceFile).toBeDefined();
      expect(file).toBe(spellingClipFile(NAMING_KEY, entry.sourceFile));
    }
    for (const file of [manifest.clips.de.normal.Haus, manifest.clips.de.slow.Haus, manifest.clips.de.normal['Das Haus ist alt.']]) {
      expect(publicNames.has(file)).toBe(false);
      expect(fs.existsSync(path.join(storeDir(audioDir, revision), file))).toBe(true);
    }
  });

  it('gives identical cards another revision and other clip names under another secret', async () => {
    const { db, audioDir, tools } = setup('naming-key-rotation');
    const first = await importBank(BANK_A, { db, audioDir, tools });
    expect(first.code).toBe(0);
    const oldRevision = first.result.revision;
    const oldManifestBytes = storeManifestBytes(audioDir, oldRevision);
    const oldManifest = JSON.parse(oldManifestBytes);
    const oldFiles = storeFiles(audioDir, oldRevision);

    const rotated = await importBank(BANK_A, { db, audioDir, tools, namingKey: OTHER_NAMING_KEY });
    expect(rotated.code).toBe(0);
    expect(rotated.result.revision).not.toBe(oldRevision);
    expect(rotated.result.rendered).toBeGreaterThan(0);
    expect(readBankRevision(db)).toBe(rotated.result.revision);
    const newManifest = JSON.parse(storeManifestBytes(audioDir, rotated.result.revision));
    for (const [speed, text] of [['normal', 'Haus'], ['slow', 'Haus'], ['normal', 'Das Haus ist alt.']]) {
      expect(newManifest.clips.de[speed][text]).not.toBe(oldManifest.clips.de[speed][text]);
      // the same course (source) name, sealed with the new key
      expect(newManifest.files[newManifest.clips.de[speed][text]].sourceFile)
        .toBe(oldManifest.files[oldManifest.clips.de[speed][text]].sourceFile);
    }
    // the old store is immutable: a round pinned to it keeps every byte it was opened with
    expect(storeManifestBytes(audioDir, oldRevision)).toEqual(oldManifestBytes);
    expect(storeFiles(audioDir, oldRevision)).toEqual(oldFiles);
  });

  it('re-imports an identical CSV under the same secret to the same revision and the same store bytes', async () => {
    const { db, audioDir, tools } = setup('same-key-again');
    const first = await importBank(BANK_A, { db, audioDir, tools });
    const revision = first.result.revision;
    const manifestBytes = storeManifestBytes(audioDir, revision);
    const files = storeFiles(audioDir, revision);
    const calls = tools.calls.length;

    const again = await importBank(BANK_A, { db, audioDir, tools });
    expect(again.code).toBe(0);
    expect(again.result.revision).toBe(revision);
    expect(again.result.rendered).toBe(0);
    expect(tools.calls).toHaveLength(calls);
    expect(storeManifestBytes(audioDir, revision)).toEqual(manifestBytes);
    expect(storeFiles(audioDir, revision)).toEqual(files);
    expect(fs.readdirSync(path.join(audioDir, 'spelling'))).toEqual([revision]);
  });

  it('serves a pinned round the same sealed URL and bytes after a re-import and a restart', async () => {
    const { db, audioDir } = setup('sealed-pinned-bytes');
    const first = await importBank(BANK_A, { db, audioDir });
    const revision = first.result.revision;
    const kid1 = await login(makeApp(db, audioDir));
    const started = await kid1.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const prompt = started.body.state.current;
    const urls = [prompt.word.audio, prompt.word.audioSlow, prompt.sentence.audio, prompt.sentence.audioSlow];
    const localPath = (url) => path.join(audioDir, url.replace(/^\/audio\//, ''));
    for (const url of urls) {
      expect(url).toMatch(new RegExp(`^/audio/spelling/${revision}/de/[0-9a-f]{16}\\.mp3$`));
      expect(fs.readFileSync(localPath(url), 'utf8')).toMatch(/^wav:/);
    }
    const before = new Map(urls.map((url) => [url, fs.readFileSync(localPath(url))]));

    // An identical import changes nothing; a rotated secret publishes another revision and store.
    expect((await importBank(BANK_A, { db, audioDir })).result.revision).toBe(revision);
    const rotated = await importBank(BANK_A, { db, audioDir, namingKey: OTHER_NAMING_KEY });
    expect(rotated.code).toBe(0);
    expect(rotated.result.revision).not.toBe(revision);

    // A restart builds its lookups from disk: the round still names its own revision and serves the same bytes.
    const kid2 = await login(makeApp(db, audioDir));
    const state = (await kid2.get(`/api/spelling/runs/${runId}`)).body;
    expect(state.current.word).toEqual(prompt.word);
    expect(state.current.sentence).toEqual(prompt.sentence);
    for (const url of urls) {
      expect((await kid2.get(url)).status).toBe(200);
      expect(fs.readFileSync(localPath(url))).toEqual(before.get(url));
    }
    const served = await finishPinnedRound(kid2, db, runId);
    for (const pair of served) {
      expect((await kid2.get(pair.audio)).status).toBe(200);
      expect((await kid2.get(pair.audioSlow)).status).toBe(200);
    }
  });

  // A category rename is the operator's decision, not the learner's: publishing may change what is eligible, but it never
  // edits an account's saved selection and never re-dates a schedule.
  it('publishing a renamed category keeps the saved selection and progress', async () => {
    const { db, audioDir } = setup('renamed-category');
    expect((await importBank(BANK_A, { db, audioDir })).code).toBe(0);
    const app = makeApp(db, audioDir);
    const admin = await adminAgent(app);
    const kid = await login(app);
    const kidId = userId(db, 'kid1');

    // The account may practise exactly the label the bank publishes.
    const set = await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Nomen'] } });
    expect(set.status).toBe(200);
    expect(set.body.user.spellingScope).toEqual({ categories: ['Nomen'], focusCardIds: null });
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({
      scope: { words: 2, categoryCount: 1, focusCount: null }, due: 0, fresh: 2, canStart: true, reason: null,
    });

    // A finished round leaves a real schedule behind; those rows are what a publish must not touch.
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    await finishPinnedRound(kid, db, started.body.state.run.id);
    const scheduled = progressRows(db, kidId);
    expect(scheduled).toHaveLength(2);

    // The next publication keeps both words and renames their category.
    const renamed = await importBank(BANK_A_RENAMED_CATEGORY, { db, audioDir });
    expect(renamed.code).toBe(0);
    expect(readLiveCards(db).map((card) => [card.word, card.category]).sort())
      .toEqual([['Haus', 'Substantive'], ['Schule', 'Substantive']]);

    // The import changed eligibility and nothing else: the saved label is still exactly what the admin chose, and the
    // admin catalog stays live-only, so it does not offer the vanished label (that comes from the saved selection).
    expect((await admin.get(`/api/admin/users/${kidId}`)).body.user.spellingScope.categories).toEqual(['Nomen']);
    expect((await admin.get('/api/admin/spelling/categories')).body)
      .toEqual({ categories: [{ category: 'Substantive', words: 2 }] });

    // The learner is offered nothing: the selection has no live words, and nothing falls back to the wider bank.
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({
      scope: { words: 0, categoryCount: 1, focusCount: null }, due: 0, fresh: 0, canStart: false, reason: 'no_scope_words',
    });
    expect((await kid.post('/api/spelling/runs')).body).toEqual({ error: 'no_scope_words' });
    expect(progressRows(db, kidId)).toEqual(scheduled); // same strengths, same due days: never paused or re-dated
    expect(db.prepare('SELECT spelling_categories FROM users WHERE id = ?').pluck().get(kidId)).toBe('["Nomen"]');

    // Saving the still-selected stale label works: a retained value stays valid after it went stale.
    const kept = await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Nomen'] } });
    expect(kept.status).toBe(200);
    expect(kept.body.user.spellingScope.categories).toEqual(['Nomen']);

    // The operator's repair: tick the new label, remove the vanished one. The word is selectable again on its old schedule.
    const repaired = await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Substantive'] } });
    expect(repaired.status).toBe(200);
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({
      scope: { words: 2, categoryCount: 1 }, due: 0, fresh: 0, canStart: false, reason: 'nothing_due',
    });
    db.prepare("UPDATE spelling_progress SET due_day = '2000-01-01' WHERE user_id = ?").run(kidId);
    const again = await kid.post('/api/spelling/runs');
    expect(again.status).toBe(201);
    expect(Object.values(pinnedCards(db, again.body.state.run.id)).map((card) => card.word).sort()).toEqual(['Haus', 'Schule']);
    expect(progressRows(db, kidId).map((row) => row.card_id)).toEqual(scheduled.map((row) => row.card_id));
  });

});
