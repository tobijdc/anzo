// Publishing and serving are one story: a round is pinned to a bank revision whose audio is an immutable store, and no
// ordinary command (an import, a course audio render, a restart) may silence it. These tests use the real import and
// render cores with a fake synthesizer; the HTTP app is built on the same database and audio directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { clipsForPacks } from '../src/audio/clips.js';
import { loadAudio } from '../src/audio/manifest.js';
import { loadContent } from '../src/content/loader.js';
import { openMemoryDb } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { readBankRevision, readLiveCards, spellingStoreDir } from '../../scripts/spelling/publish.js';
import { runImport } from '../../scripts/spelling/import.js';
import { filesOnDisk, runRender } from '../../scripts/render-audio/render.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = path.resolve(here, '../../content');
const content = loadContent({ contentDir: CONTENT_DIR });
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-publish-audio-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const HEADER = 'language,word,example_sentence,category\n';
const LOCALES = ['de-AT'];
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

function importBank(csvText, { db, audioDir, tools = fakeTools(), ...options }) {
  return runImport({
    csvText, db, audioDir, voices: VOICES, supportedLocales: LOCALES,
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

const runRow = (db, runId) => db.prepare('SELECT * FROM spelling_runs WHERE id = ?').get(runId);
const pinnedCards = (db, runId) => JSON.parse(runRow(db, runId).pinned_cards);
const pinnedWord = (db, runId, word) => Object.values(pinnedCards(db, runId)).find((card) => card.word === word);
const storeDir = (audioDir, revision) => spellingStoreDir(audioDir, revision);
const storeFiles = (audioDir, revision) => filesOnDisk(storeDir(audioDir, revision));
const storeManifestBytes = (audioDir, revision) => fs.readFileSync(path.join(storeDir(audioDir, revision), 'manifest.json'));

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
    expect(audio.preserveLegacyRuns(preMigrationDb)).toEqual(new Set());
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
    const preserveFiles = before.preserveLegacyRuns(db);
    expect(legacyRootFiles.every((file) => preserveFiles.has(file))).toBe(true);
    const legacyStore = path.join(audioDir, 'spelling', `legacy-${'a'.repeat(40)}`);
    expect(fs.existsSync(path.join(legacyStore, 'manifest.json'))).toBe(true);
    const rendered = await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles });
    expect(rendered.deleted).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(audioDir, unrelatedOrphan))).toBe(false);

    const secondOrphan = 'de/eeeeeeeeeeeeeeee.mp3';
    fs.writeFileSync(path.join(audioDir, secondOrphan), 'orphan');
    const afterFirstRender = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() }, logger: pino({ level: 'silent' }) });
    const repeatedPreserveFiles = afterFirstRender.preserveLegacyRuns(db);
    expect(legacyRootFiles.every((file) => repeatedPreserveFiles.has(file))).toBe(true);
    await runRender({ clips: courseClips, voices: VOICES, audioDir, synthesizer: tools.synthesizer,
      encode: tools.encode, modelPath: tools.modelPath, preserveFiles: repeatedPreserveFiles });
    expect(fs.existsSync(path.join(audioDir, secondOrphan))).toBe(false);
    for (const file of legacyRootFiles) {
      expect(fs.existsSync(path.join(audioDir, file))).toBe(true);
      expect((await kid.get(`/audio/${file}`)).status).toBe(200);
    }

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
    const shared = { db, audioDir, voices: VOICES, synthesizer: tools.synthesizer, encode: tools.encode,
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
});
