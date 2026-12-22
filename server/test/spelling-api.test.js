// The spelling API: summary, start/resume, read, attempt and complete over HTTP, with the answers never leaving the
// server. A temporary audio directory holds one dummy clip per needs (no rendering), and the database is in memory.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { normalizeText } from '../src/audio/clips.js';
import { loadAudio } from '../src/audio/manifest.js';
import { loadContent } from '../src/content/loader.js';
import { openMemoryDb } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import { buildManifest } from '../../scripts/render-audio/render.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = path.resolve(here, '../../content');
const content = loadContent({ contentDir: CONTENT_DIR });
const STAMP = '2026-09-01T08:00:00.000Z';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-api-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let fixtures = 0;

/** A fake rendered audio directory: one 1 KB file per word / example sentence, normal and slow, plus the manifest. */
function audioFixture(cards) {
  const dir = path.join(tmp, `audio-${(fixtures += 1)}`);
  fs.mkdirSync(dir, { recursive: true });
  const clips = [];
  const add = (speed, text) => {
    const said = normalizeText(text);
    const file = `de/${createHash('sha1').update(`${speed}\u0000${said}`).digest('hex').slice(0, 16)}.mp3`;
    fs.mkdirSync(path.join(dir, 'de'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), Buffer.alloc(1000, 7));
    clips.push({ track: 'de', speed, text: said, file });
  };
  for (const card of cards) {
    for (const speed of ['normal', 'slow']) {
      add(speed, card.word);
      if (card.exampleSentence) add(speed, card.exampleSentence);
    }
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(buildManifest(clips, {}, {})));
  return dir;
}

/** A bank row as the tests describe it: the word, its sentence and optionally the explanation the round may show. */
const card = (word, exampleSentence = `Ein Satz mit ${word}.`, clue = null) => ({ word, exampleSentence, clue });

/** The app over an in-memory database with these cards in the live bank (and their clips 'rendered'). */
function makeApp(cards, { rendered = cards } = {}) {
  const db = openMemoryDb();
  seedUsers(db);
  const audioDir = audioFixture(rendered);
  const config = {
    version: 'test', sessionSecret: 'x'.repeat(48), dataDir: tmp, audioDir, modelsDir: tmp, contentDir: CONTENT_DIR,
    clientDist: path.join(tmp, 'no-dist'), loginRateLimit: 10,
  };
  // only the spelling clips are needed here, so the loader is not asked to check every pack clip
  const audio = loadAudio({ audioDir, contentDir: CONTENT_DIR, content: { packs: new Map() } });
  const app = createApp({ db, content, audio, config, logger: pino({ level: 'silent' }) });
  const words = new Map();
  for (const entry of cards) words.set(addCard(db, entry), entry.word);
  return { db, app, words };
}

function addCard(db, { word, locale = 'de-AT', exampleSentence = null, category = 'Nomen', clue = null }) {
  const cardId = spellingCardId({ locale, word });
  db.prepare(`INSERT INTO spelling_cards
              (card_id, locale, word, example_sentence, category, clue, archived, created_at, archived_at)
              VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL)`)
    .run(cardId, locale, word, exampleSentence, category, clue, STAMP);
  return cardId;
}

/** A learner with no course at all (spelling must not depend on the lesson programme). */
function withoutCourses(db, username) {
  const id = db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);
  db.prepare('DELETE FROM user_courses WHERE user_id = ?').run(id);
  db.prepare('UPDATE users SET active_track = NULL WHERE id = ?').run(id);
  return id;
}

async function login(app, username) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ username, password: username });
  expect(res.status).toBe(200);
  return agent;
}

/** An admin agent past the forced password change: Admin → Users is where an account's scope is set. */
async function adminAgent(app) {
  const agent = await login(app, 'admin');
  expect((await agent.post('/api/auth/password').send({ current: 'admin', next: 'beheer-test-1' })).status).toBe(204);
  return agent;
}

const userId = (db, username) => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);
const storedCategories = (db, id) => db.prepare('SELECT spelling_categories FROM users WHERE id = ?').pluck().get(id);
const runCountOf = (db, id) => db.prepare('SELECT COUNT(*) FROM spelling_runs WHERE user_id = ?').pluck().get(id);

const runCardIds = (db, runId) => JSON.parse(db.prepare('SELECT card_ids FROM spelling_runs WHERE id = ?').pluck().get(runId));
const runPins = (db, runId) => JSON.parse(db.prepare('SELECT pinned_cards FROM spelling_runs WHERE id = ?').pluck().get(runId));
const runRevision = (db, runId) => db.prepare('SELECT bank_revision FROM spelling_runs WHERE id = ?').pluck().get(runId);
const attemptCount = (db, runId) => db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE run_id = ?').pluck().get(runId);
const runCount = (db) => db.prepare('SELECT COUNT(*) FROM spelling_runs').pluck().get();
const progressOf = (db, userId, cardId) => db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?')
  .get(userId, cardId);

/**
 * A state whose current prompt has the clue taken out: the clue is the one text a prompt may carry, so the strict
 * no-answer checks apply to everything else around it, and the removal is explicit instead of weakening them.
 */
const withoutClue = (state) => {
  if (!state?.current) return state;
  const { clue, ...current } = state.current;
  return { ...state, current };
};

/** Assert that none of the bank's words or example sentences occurs anywhere in a serialized response body. */
function expectNoAnswer(body, cards) {
  const json = JSON.stringify(body);
  const leaked = cards.flatMap((entry) => [entry.word, entry.exampleSentence ?? '']).filter((text) => text && json.includes(text));
  expect(leaked).toEqual([]);
}

describe('spelling API', () => {
  it('without a bank the summary says no_bank and a round is refused', async () => {
    const { app } = makeApp([]);
    const kid = await login(app, 'kid1');

    const summary = await kid.get('/api/spelling/summary');
    expect(summary.status).toBe(200);
    expect(summary.body).toEqual({
      bank: { published: false, words: 0 }, due: 0, fresh: 0, openRun: null, canStart: false, reason: 'no_bank',
    });
    expect((await kid.post('/api/spelling/runs')).body).toEqual({ error: 'no_bank' });
    expect((await kid.post('/api/spelling/runs')).status).toBe(409);
  });

  it('plays a whole round on a fresh profile with no course: start, hear, answer, finish', async () => {
    const cards = [card('Haus'), card('Schule'), card('Berg')];
    const { db, app, words } = makeApp(cards);
    const userId = withoutCourses(db, 'kid1');
    const kid = await login(app, 'kid1');

    const summary = await kid.get('/api/spelling/summary');
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({ bank: { published: true, words: 3 }, fresh: 3, due: 0, openRun: null, canStart: true, reason: null });

    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    expect(started.body.created).toBe(true);
    const { run, answered, finished, current, promptError, result } = started.body.state;
    expect(run.finished).toBe(false);
    expect(answered).toBe(0);
    expect(started.body.state.total).toBe(3);
    expect(finished).toBe(false);
    expect(promptError).toBeNull();
    expect(result).toBeNull();
    expect(typeof current.promptId).toBe('string');
    expect(current.lang).toBe('de');
    expect(Object.keys(current).sort()).toEqual(['clue', 'lang', 'promptId', 'sentence', 'word']);
    expect(current.clue).toBeNull(); // a bank without explanations answers the field, never omits it
    for (const pair of [current.word, current.sentence]) {
      expect(pair.audio).toMatch(/^\/audio\/de\/[0-9a-f]{16}\.mp3$/);
      expect(pair.audioSlow).toMatch(/^\/audio\/de\/[0-9a-f]{16}\.mp3$/);
      expect(pair.audio).not.toBe(pair.audioSlow);
    }
    // the clip is really served by the existing audio path
    const clip = await kid.get(current.word.audio);
    expect(clip.status).toBe(200);
    expect(clip.headers['content-type']).toBe('audio/mpeg');
    // no answer yet: no word, no example sentence, nothing to read the word from
    expectNoAnswer(started.body, cards);

    const runId = run.id;
    expect(runCardIds(db, runId)).toHaveLength(3);
    expect(summary.body.bank.words).toBe(3);

    // answer every prompt correctly, reading each word from the pinned card set (the test's own knowledge)
    let prompt = current;
    const order = runCardIds(db, runId).map((cardId) => words.get(cardId));
    for (const [index, word] of order.entries()) {
      const stateBefore = (await kid.get(`/api/spelling/runs/${runId}`)).body;
      expect(stateBefore.current.promptId).toBe(prompt.promptId);
      expectNoAnswer(stateBefore, cards.filter((entry) => entry.word !== word));

      const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: word });
      expect(attempt.status).toBe(200);
      expect(attempt.body.attempt).toMatchObject({
        promptId: prompt.promptId, correct: true, expected: null, differences: [], segments: [], replayed: false,
        firstAttempt: true,
      });
      expect(attempt.body.state.answered).toBe(index + 1);
      expect(attempt.body.state.total).toBe(3);
      prompt = attempt.body.state.current;
    }

    expect(prompt).toBeNull();
    expect((await kid.get(`/api/spelling/runs/${runId}`)).body.current).toBeNull();
    expect((await kid.get(`/api/spelling/runs/${runId}`)).body.finished).toBe(false);

    const completed = await kid.post(`/api/spelling/runs/${runId}/complete`);
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      replayed: false,
      result: { runId, outcome: 'completed', answered: 3, correct: 3 },
    });
    expect(completed.body.result.finishedAt).toEqual(expect.any(String));
    // Completing a first-ever round persists an award for each correct new word, not just for due reviews.
    expect(db.prepare(`SELECT COUNT(*) FROM spelling_attempts
                       WHERE run_id = ? AND first_attempt = 1 AND correct = 1 AND awarded_day IS NOT NULL`)
      .pluck().get(runId)).toBe(3);
    expect((await kid.get('/api/family?view=spelling')).body.members.find((member) => member.me))
      .toMatchObject({ xp: 15, daysPractised: 1 });

    // a one-way door: the same stored result, nothing awarded again
    const again = await kid.post(`/api/spelling/runs/${runId}/complete`);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...completed.body, replayed: true });

    const stateAfter = (await kid.get(`/api/spelling/runs/${runId}`)).body;
    expect(stateAfter).toMatchObject({ finished: true, current: null, answered: 3 });
    expect(stateAfter.result).toEqual(completed.body.result);
    expectNoAnswer(stateAfter, cards);

    // a completed round takes no attempts and cannot be revived
    const late = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: 'whatever', answer: 'Haus' });
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: 'run_finished' });

    // the schedule moved once per word, and reading the state changed nothing
    expect(attemptCount(db, runId)).toBe(3);
    expect(progressOf(db, userId, [...words.keys()][0])).toMatchObject({ strength: 1 });
  });

  it('caps correct new-word awards at ten across completed rounds in one day', async () => {
    const cards = Array.from({ length: 12 }, (_, i) => card(`Nieuw${i}`));
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');

    for (let round = 0; round < 2; round += 1) {
      const started = await kid.post('/api/spelling/runs');
      expect(started.status).toBe(201);
      const runId = started.body.state.run.id;
      expect(started.body.state.total).toBe(6);
      let prompt = started.body.state.current;
      for (const cardId of runCardIds(db, runId)) {
        const answer = await kid.post(`/api/spelling/runs/${runId}/attempt`)
          .send({ promptId: prompt.promptId, answer: words.get(cardId) });
        expect(answer.status).toBe(200);
        expect(answer.body.attempt).toMatchObject({ correct: true, firstAttempt: true });
        prompt = answer.body.state.current;
      }
      const completed = await kid.post(`/api/spelling/runs/${runId}/complete`);
      expect(completed.status).toBe(200);
    }

    expect(db.prepare(`SELECT COUNT(*) FROM spelling_attempts
                       WHERE user_id = (SELECT id FROM users WHERE username = 'kid1') AND awarded_day IS NOT NULL`)
      .pluck().get()).toBe(10);
  });

  it('resumes the same open round at the same prompt after a refresh, and concurrent starts converge on it', async () => {
    const cards = [card('Haus'), card('Schule'), card('Berg')];
    const { db, app } = makeApp(cards);
    const kid = await login(app, 'kid1');

    const first = await kid.post('/api/spelling/runs');
    expect(first.status).toBe(201);
    const runId = first.body.state.run.id;

    const resumed = await kid.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.created).toBe(false);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current.promptId).toBe(first.body.state.current.promptId);

    // reading twice neither starts nor moves anything
    const read = await kid.get(`/api/spelling/runs/${runId}`);
    expect(read.body).toEqual(resumed.body.state);
    expect(runCount(db)).toBe(1);
    expect(attemptCount(db, runId)).toBe(0);

    // the open run is offered in the summary and can be resumed
    const summary = await kid.get('/api/spelling/summary');
    expect(summary.body.openRun).toEqual({ id: runId, startedAt: read.body.run.startedAt });
    expect(summary.body.canStart).toBe(true);

    // a second tab at the same moment: one round, every caller answers it
    const cardIds = [card('Nacht'), card('Anker')];
    const other = makeApp(cardIds);
    const kid2 = await login(other.app, 'kid2');
    const calls = await Promise.all(Array.from({ length: 5 }, () => kid2.post('/api/spelling/runs')));
    expect(calls.filter((res) => res.body.created === true)).toHaveLength(1);
    expect(new Set(calls.map((res) => res.body.state.run.id)).size).toBe(1);
    expect(runCount(other.db)).toBe(1);
  });

  it('serves a prompt id keyed by the run, not derivable from the word', async () => {
    const cards = [card('Haus')];
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');

    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const cardId = runCardIds(db, runId)[0];
    const promptId = started.body.state.current.promptId;
    // The old, unkeyed derivation a client could replay for a fresh run's first prompt.
    const oldPromptId = createHash('sha1')
      .update(`${runId}\u0000${spellingCardId({ locale: 'de-AT', word: 'Haus' })}\u00001`)
      .digest('hex').slice(0, 16);
    expect(cardId).toBe(spellingCardId({ locale: 'de-AT', word: 'Haus' }));
    expect(promptId).toMatch(/^[0-9a-f]{16}$/);
    expect(promptId).not.toBe(oldPromptId);

    const secret = db.prepare('SELECT prompt_secret FROM spelling_runs WHERE id = ?').pluck().get(runId);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(started.body)).not.toContain(secret);

    const reread = await kid.get(`/api/spelling/runs/${runId}`);
    expect(reread.body.current.promptId).toBe(promptId);
    expect(JSON.stringify(reread.body)).not.toContain(secret);

    const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId, answer: words.get(cardId) });
    expect(attempt.status).toBe(200);
    expect(attempt.body.attempt).toMatchObject({ promptId, correct: true });
    expect(JSON.stringify(attempt.body)).not.toContain(secret);
  });

  it('gives two runs of the same learner over the same bank different prompt ids for the same card', async () => {
    const cards = [card('Haus')];
    const { db, app } = makeApp(cards);
    const kid = await login(app, 'kid1');

    const first = await kid.post('/api/spelling/runs');
    const firstRunId = first.body.state.run.id;
    const firstCardId = runCardIds(db, firstRunId)[0];
    const firstPromptId = first.body.state.current.promptId;
    expect((await kid.post(`/api/spelling/runs/${firstRunId}/end`)).status).toBe(200);

    const second = await kid.post('/api/spelling/runs');
    expect(second.body.created).toBe(true);
    const secondRunId = second.body.state.run.id;
    expect(secondRunId).not.toBe(firstRunId);
    expect(runCardIds(db, secondRunId)).toEqual([firstCardId]);
    expect(second.body.state.current.promptId).not.toBe(firstPromptId);
  });

  it('returns the same verdict for a replayed attempt and stores nothing twice', async () => {
    const cards = [card('Haus'), card('Schule'), card('Berg')];
    const { db, app, words } = makeApp(cards);
    const userId = withoutCourses(db, 'kid1');
    const kid = await login(app, 'kid1');

    const { body } = await kid.post('/api/spelling/runs');
    const runId = body.state.run.id;
    const prompt = body.state.current;
    const order = runCardIds(db, runId);
    const answer = words.get(order[0]);

    const first = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer });
    expect(first.status).toBe(200);
    expect(first.body.attempt.correct).toBe(true);
    const afterFirst = progressOf(db, userId, order[0]);

    const replay = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer });
    expect(replay.status).toBe(200);
    expect(replay.body.attempt).toEqual({ ...first.body.attempt, replayed: true });
    expect(replay.body.state).toEqual(first.body.state);
    expect(attemptCount(db, runId)).toBe(1);
    expect(progressOf(db, userId, order[0])).toEqual(afterFirst);

    // a wrong answer names the expected spelling and the differing characters, once
    const next = first.body.state.current;
    const nextWord = words.get(runCardIds(db, runId)[1]);
    const wrong = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: next.promptId, answer: `${nextWord}x` });
    expect(wrong.status).toBe(200);
    expect(wrong.body.attempt).toMatchObject({ correct: false, expected: nextWord, replayed: false });
    expect(wrong.body.attempt.differences).toEqual([nextWord.length]);
    expect(wrong.body.attempt.firstDifference).toBe(nextWord.length);
    expect(attemptCount(db, runId)).toBe(2);
    const replayWrong = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: next.promptId, answer: `${nextWord}x` });
    expect(replayWrong.body.attempt).toEqual({ ...wrong.body.attempt, replayed: true });
    expect(attemptCount(db, runId)).toBe(2);
  });

  it('refuses a submission for a prompt that is no longer current, and does not spend its retry', async () => {
    const cards = ['Haus', 'Schule', 'Berg', 'Nacht', 'Anker', 'Balken'].map((word) => card(word));
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');

    const { body } = await kid.post('/api/spelling/runs');
    const runId = body.state.run.id;
    const order = runCardIds(db, runId);
    const prompt = body.state.current;

    // a miss on the first card: the retry is scheduled further down the round
    const missed = words.get(order[0]);
    const wrong = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: 'falsch' });
    expect(wrong.status).toBe(200);
    expect(wrong.body.attempt).toMatchObject({ correct: false, expected: missed });
    expect(wrong.body.state.current.promptId).not.toBe(prompt.promptId);
    expect(attemptCount(db, runId)).toBe(1);

    // the answered prompt is stale for a different answer, and the retry of the missed word is not consumed
    const stale = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: missed });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: 'prompt_stale' });
    expect(attemptCount(db, runId)).toBe(1);

    // an unknown prompt id is stale too, and changes nothing
    const unknown = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: 'deadbeefdeadbeef', answer: 'Haus' });
    expect(unknown.status).toBe(409);
    expect(unknown.body).toEqual({ error: 'prompt_stale' });
    expect(attemptCount(db, runId)).toBe(1);

    // the caller re-reads the state and answers what it names
    const reread = await kid.get(`/api/spelling/runs/${runId}`);
    expect(reread.status).toBe(200);
    const word = words.get(runCardIds(db, runId).find((cardId) => cardId !== order[0]));
    const answered = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: reread.body.current.promptId, answer: word });
    expect(answered.status).toBe(200);
    expect(answered.body.attempt.correct).toBe(true);
  });

  it('brings a missed word back as a delayed retry with a new prompt id, and completes after it', async () => {
    const cards = ['Haus', 'Schule', 'Berg', 'Nacht', 'Anker', 'Balken'].map((word) => card(word));
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');

    const { body } = await kid.post('/api/spelling/runs');
    const runId = body.state.run.id;
    const order = runCardIds(db, runId);
    expect(order).toHaveLength(6);
    const first = body.state.current;
    const missed = words.get(order[0]);

    const wrong = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: first.promptId, answer: 'falsch' });
    expect(wrong.status).toBe(200);
    let prompt = wrong.body.state.current;
    // the miss adds the delayed retry to the round: one prompt answered, six left of seven
    expect(wrong.body.state).toMatchObject({ answered: 1, total: 7 });

    // the five cards that come before the retry are answered correctly
    for (let i = 1; i < 6; i += 1) {
      const word = words.get(runCardIds(db, runId)[i]);
      const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: word });
      expect(attempt.status).toBe(200);
      prompt = attempt.body.state.current;
    }

    // the retry is the same word with the same audio, under a new per-occurrence prompt id
    expect(prompt.promptId).not.toBe(first.promptId);
    expect(prompt.word).toEqual(first.word);
    expect(prompt.sentence).toEqual(first.sentence);
    expect((await kid.get(`/api/spelling/runs/${runId}`)).body.answered).toBe(6);

    const retried = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: missed });
    expect(retried.status).toBe(200);
    // the retry is unscored: it carries the first attempt's schedule and moves nothing
    expect(retried.body.attempt).toMatchObject({
      correct: true, firstAttempt: false, replayed: false, expected: null, answer: missed,
      strength: wrong.body.attempt.strength, dueDay: wrong.body.attempt.dueDay,
    });
    expect(retried.body.state.current).toBeNull();
    expect(attemptCount(db, runId)).toBe(7);

    const completed = await kid.post(`/api/spelling/runs/${runId}/complete`);
    expect(completed.status).toBe(200);
    expect(completed.body.result).toMatchObject({ outcome: 'completed', answered: 7, correct: 6 });
    expect((await kid.get(`/api/spelling/runs/${runId}`)).body).toMatchObject({ answered: 7, total: 7, finished: true });
    expect(db.prepare(`SELECT COUNT(*) FROM spelling_attempts
                       WHERE run_id = ? AND first_attempt = 1 AND correct = 1 AND awarded_day IS NOT NULL`)
      .pluck().get(runId)).toBe(5); // the correct retry cannot make the missed first attempt score

    // the schedule followed the first attempt only: the miss is due tomorrow, not sooner or later
    const progress = progressOf(db, db.prepare('SELECT id FROM users WHERE username = ?').pluck().get('kid1'), order[0]);
    expect(progress.strength).toBe(1);
  });

  it('accepts the same wrong answer again at the retry prompt and lets the round finish', async () => {
    const cards = ['Haus', 'Schule', 'Berg', 'Nacht', 'Anker', 'Balken'].map((word) => card(word));
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');

    const { body } = await kid.post('/api/spelling/runs');
    const runId = body.state.run.id;
    const order = runCardIds(db, runId);
    const first = body.state.current;
    const missed = words.get(order[0]);

    const wrong = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: first.promptId, answer: 'falsch' });
    expect(wrong.status).toBe(200);
    expect(wrong.body.attempt).toMatchObject({ firstAttempt: true, correct: false, replayed: false });

    // answer the five cards before the delayed retry
    let prompt = wrong.body.state.current;
    for (let i = 1; i < 6; i += 1) {
      const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`)
        .send({ promptId: prompt.promptId, answer: words.get(order[i]) });
      expect(attempt.status).toBe(200);
      prompt = attempt.body.state.current;
    }
    // the retry is a new prompt id; retyping the very same miss is a real answer, not a replay of the first one
    expect(prompt.promptId).not.toBe(first.promptId);
    expect(prompt.word).toEqual(first.word);
    const retried = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: prompt.promptId, answer: 'falsch' });
    expect(retried.status).toBe(200);
    expect(retried.body.attempt).toMatchObject({ firstAttempt: false, correct: false, replayed: false, answer: 'falsch' });
    expect(retried.body.state).toMatchObject({ answered: 7, current: null, finished: false });
    expect(attemptCount(db, runId)).toBe(7);
    // the first attempt alone moved the schedule
    const userId = db.prepare('SELECT id FROM users WHERE username = ?').pluck().get('kid1');
    expect(progressOf(db, userId, order[0])).toMatchObject({ strength: 1 });

    // a second submission of the answered retry prompt replays it and writes nothing
    const replay = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: prompt.promptId, answer: 'falsch' });
    expect(replay.status).toBe(200);
    expect(replay.body.attempt).toEqual({ ...retried.body.attempt, replayed: true });
    expect(attemptCount(db, runId)).toBe(7);

    // the round can now be finished
    const completed = await kid.post(`/api/spelling/runs/${runId}/complete`);
    expect(completed.status).toBe(200);
    expect(completed.body.result).toMatchObject({ outcome: 'completed', answered: 7, correct: 5 });
  });

  it('cannot complete a round the engine still requires an answer for', async () => {
    const { app } = makeApp([card('Haus'), card('Schule')]);
    const kid = await login(app, 'kid1');
    const { body } = await kid.post('/api/spelling/runs');
    const incomplete = await kid.post(`/api/spelling/runs/${body.state.run.id}/complete`);
    expect(incomplete.status).toBe(409);
    expect(incomplete.body).toEqual({ error: 'run_incomplete' });
  });

  it('keeps another learner\'s run and an unknown run indistinguishable', async () => {
    const { db, app } = makeApp([card('Haus'), card('Schule')]);
    const kid1 = await login(app, 'kid1');
    const kid2 = await login(app, 'kid2');
    const { body } = await kid1.post('/api/spelling/runs');
    const runId = body.state.run.id;
    const promptId = body.state.current.promptId;

    const foreign = [
      await kid2.get(`/api/spelling/runs/${runId}`),
      await kid2.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId, answer: 'Haus' }),
      await kid2.post(`/api/spelling/runs/${runId}/complete`),
      await kid2.post(`/api/spelling/runs/${runId}/end`),
    ];
    const unknown = [
      await kid2.get('/api/spelling/runs/999999'),
      await kid2.post('/api/spelling/runs/999999/attempt').send({ promptId, answer: 'Haus' }),
      await kid2.post('/api/spelling/runs/999999/complete'),
      await kid2.post('/api/spelling/runs/999999/end'),
    ];
    for (const [index, res] of foreign.entries()) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'run_not_found' });
      expect(res.body).toEqual(unknown[index].body);
      expect(unknown[index].status).toBe(404);
    }
    // the foreign calls changed nothing
    expect(attemptCount(db, runId)).toBe(0);
    expect(db.prepare('SELECT finished_at FROM spelling_runs WHERE id = ?').pluck().get(runId)).toBeNull();
    expect(db.prepare('SELECT outcome FROM spelling_runs WHERE id = ?').pluck().get(runId)).toBeNull();
  });

  it('refuses unauthenticated and malformed requests with the existing answers', async () => {
    const { db, app } = makeApp([card('Haus'), card('Schule')]);
    const anonymous = request(app);
    expect((await anonymous.get('/api/spelling/summary')).status).toBe(401);
    expect((await anonymous.get('/api/spelling/summary')).body).toEqual({ error: 'unauthenticated' });
    expect((await anonymous.post('/api/spelling/runs')).body).toEqual({ error: 'unauthenticated' });
    expect((await anonymous.get('/api/spelling/runs/1')).status).toBe(401);
    expect((await anonymous.post('/api/spelling/runs/1/attempt').send({ promptId: 'x', answer: 'y' })).status).toBe(401);
    expect((await anonymous.post('/api/spelling/runs/1/complete')).status).toBe(401);
    expect((await anonymous.post('/api/spelling/runs/1/end')).status).toBe(401);

    const kid = await login(app, 'kid1');
    const { body } = await kid.post('/api/spelling/runs');
    const runId = body.state.run.id;
    const promptId = body.state.current.promptId;

    const cases = [
      [{ answer: 'Haus' }, 'invalid_prompt'],
      [{ promptId: '', answer: 'Haus' }, 'invalid_prompt'],
      [{ promptId: 42, answer: 'Haus' }, 'invalid_prompt'],
      [{ promptId, answer: 42 }, 'invalid_answer'],
      [{ promptId, answer: 'x'.repeat(5001) }, 'invalid_answer'],
      [{ promptId, answer: '\ud800' }, 'invalid_answer'],
      [{ promptId }, 'invalid_answer'],
    ];
    for (const [payload, error] of cases) {
      const res = await kid.post(`/api/spelling/runs/${runId}/attempt`).send(payload);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error });
    }
    // a broken JSON body is the app's existing validation answer
    const broken = await kid.post(`/api/spelling/runs/${runId}/attempt`).set('Content-Type', 'application/json').send('{"promptId":');
    expect(broken.status).toBe(400);
    expect(broken.body).toEqual({ error: 'invalid_json' });
    expect(attemptCount(db, runId)).toBe(0);
  });

  it('rejects an unpaired surrogate without advancing the prompt or breaking a valid replay', async () => {
    const { db, app } = makeApp([card('Haus')]);
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    const promptId = started.body.state.current.promptId;

    const bad = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId, answer: '\ud800' });
    expect([bad.status, bad.body]).toEqual([400, { error: 'invalid_answer' }]);
    expect(attemptCount(db, runId)).toBe(0);
    expect((await kid.get(`/api/spelling/runs/${runId}`)).body.current.promptId).toBe(promptId);

    // A valid answer still accepts surrounding spaces and a trailing mark, and its normalised repeat replays without writing again.
    const first = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId, answer: ' Haus ' });
    expect(first.status).toBe(200);
    expect(first.body.attempt).toMatchObject({ correct: true, answer: 'Haus', replayed: false });
    const replay = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId, answer: ' Haus ' });
    expect(replay.status).toBe(200);
    expect(replay.body.attempt).toEqual({ ...first.body.attempt, replayed: true });
    expect(attemptCount(db, runId)).toBe(1);
  });

  it('does not compose a submitted combining mark when grading over HTTP', async () => {
    const { app } = makeApp([card('Bär')]);
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const prompt = started.body.state.current;

    const attempt = await kid.post(`/api/spelling/runs/${started.body.state.run.id}/attempt`)
      .send({ promptId: prompt.promptId, answer: ' Ba\u0308r ' });
    expect(attempt.status).toBe(200);
    expect(attempt.body.attempt).toMatchObject({ correct: false, answer: 'Ba\u0308r', expected: 'Bär' });
    expect(attempt.body.attempt.differences).toEqual([1, 2, 3]);
    // the alignment keeps the combining mark and the composed letter apart too: a → [1,3), ä → [1,2)
    expect(attempt.body.attempt.segments).toEqual([{ kind: 'replace', a: [1, 3], b: [1, 2] }]);
  });

  it('reports the two-axis alignment of a wrong answer only after it was answered, and a replay repeats it', async () => {
    const cards = [card('Haus')];
    const { db, app } = makeApp(cards);
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    const prompt = started.body.state.current;

    // nothing about the word itself, and no alignment, before the answer is earned
    expectNoAnswer(started.body, cards);
    expect(JSON.stringify(started.body)).not.toContain('segments');

    const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: 'aus' });
    expect(attempt.status).toBe(200);
    expect(attempt.body.attempt).toMatchObject({
      correct: false,
      answer: 'aus',
      expected: 'Haus',
      // the position-by-position fields keep their old meaning: every position differs
      firstDifference: 0,
      differences: [0, 1, 2, 3],
      // the alignment marks the one missing letter on the expected side, at its start
      segments: [{ kind: 'missing', a: [0, 0], b: [0, 1] }],
      replayed: false,
    });

    const replay = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: 'aus' });
    expect(replay.status).toBe(200);
    expect(replay.body.attempt).toEqual({ ...attempt.body.attempt, replayed: true });
    expect(replay.body.attempt.segments).toEqual([{ kind: 'missing', a: [0, 0], b: [0, 1] }]);
    expect(attemptCount(db, runId)).toBe(1);
  });

  it('grades an over-long pair correctly and leaves its alignment out', async () => {
    const word = 'a'.repeat(130);
    const { app } = makeApp([{ word, exampleSentence: null }]);
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const prompt = started.body.state.current;

    // 131 × 131 cells exceed the alignment budget, so the verdict carries no spans but is graded as before
    const attempt = await kid.post(`/api/spelling/runs/${started.body.state.run.id}/attempt`)
      .send({ promptId: prompt.promptId, answer: `b${'a'.repeat(129)}` });
    expect(attempt.status).toBe(200);
    expect(attempt.body.attempt).toMatchObject({
      correct: false, answer: `b${'a'.repeat(129)}`, expected: word, firstDifference: 0, differences: [0], segments: null,
    });
  });

  it('accepts a correct answer padded with spaces past the old course limit', async () => {
    const { app } = makeApp([card('Haus')]);
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const prompt = started.body.state.current;
    const padded = `${' '.repeat(400)}Haus${' '.repeat(400)}`;

    const attempt = await kid.post(`/api/spelling/runs/${started.body.state.run.id}/attempt`)
      .send({ promptId: prompt.promptId, answer: padded });
    expect(attempt.status).toBe(200);
    expect(attempt.body.attempt).toMatchObject({ correct: true, answer: 'Haus' });
  });

  it('accepts the exact answer to a bank word at the spelling limit', async () => {
    const word = 'a'.repeat(5000);
    const { app } = makeApp([{ word, exampleSentence: null }]);
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const prompt = started.body.state.current;

    const attempt = await kid.post(`/api/spelling/runs/${started.body.state.run.id}/attempt`)
      .send({ promptId: prompt.promptId, answer: word });
    expect(attempt.status).toBe(200);
    expect(attempt.body.attempt).toMatchObject({ correct: true, answer: word });
  });

  it('never names an unanswered word in any ungraded response', async () => {
    const cards = [card('Haus'), card('Schule'), card('Berg'), card('Nacht')];
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');

    const ungraded = [await kid.get('/api/spelling/summary'), await kid.post('/api/spelling/runs')];
    const runId = ungraded[1].body.state.run.id;
    expectNoAnswer(ungraded[0].body, cards);
    expectNoAnswer(ungraded[1].body, cards);

    ungraded.push(await kid.get(`/api/spelling/runs/${runId}`));
    expectNoAnswer(ungraded.at(-1).body, cards);

    // a wrong answer earns its own word, but the state it advances to names no other one
    const prompt = ungraded[1].body.state.current;
    const missed = words.get(runCardIds(db, runId)[0]);
    const wrong = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: prompt.promptId, answer: 'falsch' });
    expectNoAnswer(wrong.body.state, cards.filter((entry) => entry.word !== missed));

    // the raw text of the words and sentences is nowhere in the ungraded responses
    for (const res of ungraded) {
      const json = JSON.stringify(res.body);
      for (const entry of cards) {
        expect(json).not.toContain(entry.word);
        expect(json).not.toContain(entry.exampleSentence);
      }
    }
  });

  it('reports a missing clip as a prompt error instead of falling back to the typed word', async () => {
    const cards = [card('Haus'), card('Schule')];
    const { app } = makeApp(cards, { rendered: [] });
    const kid = await login(app, 'kid1');

    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    expect(started.body.state).toMatchObject({ current: null, promptError: 'audio_missing', finished: false });
    expectNoAnswer(started.body, cards);

    const state = await kid.get(`/api/spelling/runs/${started.body.state.run.id}`);
    expect(state.body).toMatchObject({ current: null, promptError: 'audio_missing' });
    const attempt = await kid.post(`/api/spelling/runs/${started.body.state.run.id}/attempt`).send({ promptId: 'deadbeefdeadbeef', answer: 'Haus' });
    expect(attempt.body).toEqual({ error: 'prompt_stale' });
  });

  it('ends a round whose prompt cannot be served, and Start then opens a different round', async () => {
    // A playable word waits in the bank but is not due yet, so the dead-end round is exactly the two unrendered words.
    const cards = [card('Haus'), card('Schule')];
    const playable = card('Berg');
    const { db, app, words } = makeApp([...cards, playable], { rendered: [playable] });
    const userId = db.prepare('SELECT id FROM users WHERE username = ?').pluck().get('kid1');
    const playableId = [...words].find(([, word]) => word === playable.word)[0];
    db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
                VALUES (?, ?, 1, '2999-12-31', ?, ?)`).run(userId, playableId, STAMP, STAMP);
    const kid = await login(app, 'kid1');

    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    expect(started.body.state).toMatchObject({ current: null, promptError: 'audio_missing', finished: false });
    const runId = started.body.state.run.id;

    // the dead end: no prompt to answer, /complete refuses, and Start keeps resuming that same run
    const incomplete = await kid.post(`/api/spelling/runs/${runId}/complete`);
    expect(incomplete.status).toBe(409);
    expect(incomplete.body).toEqual({ error: 'run_incomplete' });
    const resumed = await kid.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.created).toBe(false);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state).toMatchObject({ current: null, promptError: 'audio_missing' });

    // /end is the way out: ended early, nothing answered, nothing replayed
    const ended = await kid.post(`/api/spelling/runs/${runId}/end`);
    expect(ended.status).toBe(200);
    expect(ended.body).toEqual({
      result: {
        runId,
        outcome: 'ended_early',
        startedAt: started.body.state.run.startedAt,
        finishedAt: expect.any(String),
        answered: 0,
        correct: 0,
      },
      replayed: false,
    });
    expectNoAnswer(ended.body, [...cards, playable]);
    expect(db.prepare('SELECT COUNT(*) FROM spelling_attempts').pluck().get()).toBe(0);

    // a repeat answers with the stored outcome, and so does /complete afterwards
    const repeat = await kid.post(`/api/spelling/runs/${runId}/end`);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual({ result: ended.body.result, replayed: true });
    expect((await kid.post(`/api/spelling/runs/${runId}/complete`)).body)
      .toEqual({ result: ended.body.result, replayed: true });
    expect(db.prepare('SELECT finished_at FROM spelling_runs WHERE id = ?').pluck().get(runId)).toBe(ended.body.result.finishedAt);

    // Home no longer offers a resume, and the next Start is a different run
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({ openRun: null, canStart: true });
    db.prepare("UPDATE spelling_progress SET due_day = '2020-01-01' WHERE user_id = ?").run(userId);
    const fresh = await kid.post('/api/spelling/runs');
    expect(fresh.status).toBe(201);
    expect(fresh.body.created).toBe(true);
    expect(fresh.body.state.run.id).not.toBe(runId);
    // the playable word is served: this round has a prompt
    expect(fresh.body.state).toMatchObject({ current: expect.objectContaining({ promptId: expect.any(String) }), promptError: null });
  });

  it('ends an answered round early without settling points, a practice day or a goal', async () => {
    const cards = ['Haus', 'Schule', 'Berg', 'Baum'].map((word) => card(word));
    const { db, app, words } = makeApp(cards);
    const userId = withoutCourses(db, 'kid1');
    // a goal low enough that one completed round reaches it, so the goal row really exists before the early end
    db.prepare('UPDATE users SET daily_goal = 20 WHERE id = ?').run(userId);
    const kid = await login(app, 'kid1');

    // a completed round: its words are awarded, and the day's goal is recorded
    const first = await kid.post('/api/spelling/runs');
    const firstRunId = first.body.state.run.id;
    let state = first.body.state;
    for (const cardId of runCardIds(db, firstRunId)) {
      const answer = await kid.post(`/api/spelling/runs/${firstRunId}/attempt`)
        .send({ promptId: state.current.promptId, answer: words.get(cardId) });
      expect(answer.status).toBe(200);
      state = answer.body.state;
    }
    const completed = await kid.post(`/api/spelling/runs/${firstRunId}/complete`);
    expect(completed.body.result).toMatchObject({ outcome: 'completed', answered: 4, correct: 4 });
    expect(db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE awarded_day IS NOT NULL').pluck().get()).toBe(4);
    expect(db.prepare('SELECT COUNT(*) FROM daily_goal_days WHERE user_id = ?').pluck().get(userId)).toBe(1);

    // a fresh two-card round, its first word answered correctly and in no way settled yet
    db.prepare("UPDATE spelling_progress SET due_day = '2020-01-01' WHERE user_id = ? AND card_id IN (?, ?)")
      .run(userId, ...runCardIds(db, firstRunId).slice(0, 2));
    const second = await kid.post('/api/spelling/runs');
    expect(second.status).toBe(201);
    const runId = second.body.state.run.id;
    expect(runId).not.toBe(firstRunId);
    expect(second.body.state).toMatchObject({ answered: 0, total: 2 });
    const order = runCardIds(db, runId);
    const answered = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: second.body.state.current.promptId, answer: words.get(order[0]) });
    expect(answered.status).toBe(200);
    expect(answered.body.attempt).toMatchObject({ correct: true, firstAttempt: true });
    const nextPromptId = answered.body.state.current.promptId;
    expect(db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE run_id = ? AND awarded_day IS NOT NULL').pluck().get(runId))
      .toBe(0);

    const snapshot = () => ({
      attempts: db.prepare('SELECT * FROM spelling_attempts ORDER BY id').all(),
      progress: db.prepare('SELECT * FROM spelling_progress ORDER BY user_id, card_id').all(),
      stats: db.prepare('SELECT * FROM user_stats ORDER BY user_id').all(),
      practice: db.prepare('SELECT * FROM practice_sessions ORDER BY id').all(),
      goalDays: db.prepare('SELECT * FROM daily_goal_days ORDER BY user_id, day').all(),
    });
    const before = snapshot();

    const ended = await kid.post(`/api/spelling/runs/${runId}/end`);
    expect(ended.status).toBe(200);
    expect(ended.body).toEqual({
      result: {
        runId,
        outcome: 'ended_early',
        startedAt: second.body.state.run.startedAt,
        finishedAt: expect.any(String),
        answered: 1,
        correct: 1,
      },
      replayed: false,
    });

    // nothing was settled and no practice day or goal was recorded, but the stored attempts and schedules stay
    expect(snapshot()).toEqual(before);
    expect(db.prepare('SELECT outcome FROM spelling_runs WHERE id = ?').pluck().get(runId)).toBe('ended_early');
    expect(db.prepare('SELECT COUNT(*) FROM spelling_runs WHERE user_id = ? AND finished_at IS NULL').pluck().get(userId)).toBe(0);

    // the ended round takes no further answer, and a replay of /end settles nothing a second time
    const late = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId: nextPromptId, answer: 'Haus' });
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: 'run_finished' });
    expect((await kid.post(`/api/spelling/runs/${runId}/end`)).body).toEqual({ result: ended.body.result, replayed: true });
    expect(snapshot()).toEqual(before);
  });

  it('replays an exact empty answer after finish without changing settlement', async () => {
    const cards = ['Haus', 'Schule', 'Berg', 'Baum', 'Wasser', 'Sonne', 'Blume'].map((word) => card(word));
    const { db, app, words } = makeApp(cards);
    const userId = withoutCourses(db, 'kid1');
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    const order = runCardIds(db, runId);
    const firstPrompt = started.body.state.current;

    const empty = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: firstPrompt.promptId, answer: '' });
    expect(empty.status).toBe(200);
    expect(empty.body.attempt).toMatchObject({ correct: false, answer: '', replayed: false });

    let state = empty.body.state;
    for (const cardId of order.slice(1)) {
      const answer = await kid.post(`/api/spelling/runs/${runId}/attempt`)
        .send({ promptId: state.current.promptId, answer: words.get(cardId) });
      expect(answer.status).toBe(200);
      state = answer.body.state;
    }
    const retryPrompt = state.current;
    expect(retryPrompt.promptId).not.toBe(firstPrompt.promptId);
    const retry = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: retryPrompt.promptId, answer: words.get(order[0]) });
    expect(retry.status).toBe(200);
    expect(retry.body.state.current).toBeNull();
    expect((await kid.post(`/api/spelling/runs/${runId}/complete`)).body.replayed).toBe(false);

    const before = {
      attempts: attemptCount(db, runId),
      progress: db.prepare('SELECT * FROM spelling_progress WHERE user_id = ? ORDER BY card_id').all(userId),
      stats: db.prepare('SELECT * FROM user_stats WHERE user_id = ?').get(userId),
      practice: db.prepare('SELECT * FROM practice_sessions WHERE user_id = ? ORDER BY id').all(userId),
      goalDays: db.prepare('SELECT * FROM daily_goal_days WHERE user_id = ? ORDER BY day').all(userId),
    };
    const replay = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: firstPrompt.promptId, answer: '' });
    expect(replay.status).toBe(200);
    expect(replay.body.attempt).toEqual({ ...empty.body.attempt, replayed: true });
    expect(replay.body.state.finished).toBe(true);

    const changed = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: firstPrompt.promptId, answer: 'different' });
    expect(changed.status).toBe(409);
    expect(changed.body).toEqual({ error: 'run_finished' });
    expect({
      attempts: attemptCount(db, runId),
      progress: db.prepare('SELECT * FROM spelling_progress WHERE user_id = ? ORDER BY card_id').all(userId),
      stats: db.prepare('SELECT * FROM user_stats WHERE user_id = ?').get(userId),
      practice: db.prepare('SELECT * FROM practice_sessions WHERE user_id = ? ORDER BY id').all(userId),
      goalDays: db.prepare('SELECT * FROM daily_goal_days WHERE user_id = ? ORDER BY day').all(userId),
    }).toEqual(before);
  });

  it('resumes a pinned run after its bank cards are archived, and finishes it normally', async () => {
    const cards = [card('Haus'), card('Schule')];
    const { db, app, words } = makeApp(cards);
    const userId = withoutCourses(db, 'kid1');
    const kid = await login(app, 'kid1');

    for (const cardId of db.prepare('SELECT card_id FROM spelling_cards').pluck().all()) {
      db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
                  VALUES (?, ?, 1, '2999-12-31', ?, ?)`).run(userId, cardId, STAMP, STAMP);
    }
    const waiting = await kid.get('/api/spelling/summary');
    expect(waiting.body).toMatchObject({ bank: { published: true, words: 2 }, due: 0, fresh: 0, canStart: false, reason: 'nothing_due' });
    expect((await kid.post('/api/spelling/runs')).body).toEqual({ error: 'nothing_due' });

    db.prepare("UPDATE spelling_progress SET due_day = '2020-01-01' WHERE user_id = ?").run(userId);
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const promptId = started.body.state.current.promptId;
    const order = runCardIds(db, runId);

    db.prepare('UPDATE spelling_cards SET archived = 1, archived_at = ? WHERE archived = 0').run(STAMP);
    const summary = await kid.get('/api/spelling/summary');
    expect(summary.body).toMatchObject({ bank: { published: false, words: 0 }, canStart: true, reason: null,
      openRun: { id: runId, startedAt: started.body.state.run.startedAt } });
    expectNoAnswer(summary.body, cards);

    const resumed = await kid.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.created).toBe(false);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current.promptId).toBe(promptId);
    expectNoAnswer(resumed.body, cards);
    const reread = await kid.get(`/api/spelling/runs/${runId}`);
    expect(reread.body.current.promptId).toBe(promptId);
    expectNoAnswer(reread.body, cards);

    const first = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId, answer: words.get(order[0]) });
    expect(first.status).toBe(200);
    expect(first.body.attempt).toMatchObject({ correct: true, answer: words.get(order[0]) });
    let state = first.body.state;
    const nextCardId = order.find((id) => id !== order[0]);
    const next = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: state.current.promptId, answer: words.get(nextCardId) });
    expect(next.status).toBe(200);
    expect(next.body.attempt.correct).toBe(true);
    expect(next.body.state.current).toBeNull();
    expect(attemptCount(db, runId)).toBe(2);
    const finished = await kid.post(`/api/spelling/runs/${runId}/complete`);
    expect(finished.body.replayed).toBe(false);
    const late = await kid.post(`/api/spelling/runs/${runId}/attempt`).send({ promptId, answer: 'different' });
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: 'run_finished' });
  });

  it('keeps card text pinned to an open run while new runs use the updated bank row', async () => {
    const oldCard = card('Haus', 'Der alte Satz.');
    const newSentence = 'Der neue Satz.';
    const { db, app, words } = makeApp([oldCard], { rendered: [oldCard, { ...oldCard, exampleSentence: newSentence }] });
    const kid1 = await login(app, 'kid1');
    const kid2 = await login(app, 'kid2');
    const started = await kid1.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const firstPrompt = started.body.state.current;
    const cardId = runCardIds(db, runId)[0];
    const originalRevision = db.prepare('SELECT bank_revision FROM spelling_runs WHERE id = ?').pluck().get(runId);
    db.prepare('UPDATE spelling_cards SET example_sentence = ?, category = ? WHERE card_id = ?')
      .run(newSentence, 'Updated', cardId);

    const resumed = await kid1.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current.promptId).toBe(firstPrompt.promptId);
    expect(resumed.body.state.current.sentence).toEqual(firstPrompt.sentence);
    expectNoAnswer(resumed.body, [oldCard, { ...oldCard, exampleSentence: newSentence }]);

    const answer = await kid1.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: firstPrompt.promptId, answer: words.get(cardId) });
    expect(answer.status).toBe(200);
    expect(answer.body.attempt.correct).toBe(true);
    expect((await kid1.post(`/api/spelling/runs/${runId}/complete`)).body.replayed).toBe(false);

    const fresh = await kid2.post('/api/spelling/runs');
    expect(fresh.status).toBe(201);
    expect(fresh.body.state.current.sentence.audio).not.toBe(firstPrompt.sentence.audio);
    expect(fresh.body.state.current.sentence.audioSlow).not.toBe(firstPrompt.sentence.audioSlow);
    expect(db.prepare('SELECT bank_revision FROM spelling_runs WHERE id = ?').pluck().get(fresh.body.state.run.id))
      .not.toBe(originalRevision);
    expectNoAnswer(fresh.body, [oldCard, { ...oldCard, exampleSentence: newSentence }]);
    expect((await kid2.get(fresh.body.state.current.sentence.audio)).status).toBe(200);
  });

  it('pins a card’s explanation into the round, keeps it after a re-import and never names it once the round ended', async () => {
    const CLUE = {
      Haus: 'Ein Gebäude, in dem Menschen wohnen.',
      Berg: 'Eine hohe Erhebung im Gelände.',
    };
    const NEXT = 'Etwas ganz anderes, das der neue Bankimport trägt.';
    const cards = [card('Haus', undefined, CLUE.Haus), card('Berg', undefined, CLUE.Berg)];
    const { db, app, words } = makeApp(cards);
    const kid1 = await login(app, 'kid1');
    const kid2 = await login(app, 'kid2');

    const started = await kid1.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const [firstId, secondId] = runCardIds(db, runId);
    const wordOf = (cardId) => words.get(cardId);

    // the current prompt carries exactly its own pinned text: the key list is still closed, the other card's is absent
    const current = started.body.state.current;
    expect(Object.keys(current).sort()).toEqual(['clue', 'lang', 'promptId', 'sentence', 'word']);
    expect(current.clue).toBe(CLUE[wordOf(firstId)]);
    expect(JSON.stringify(started.body)).not.toContain(CLUE[wordOf(secondId)]);
    // with that one field taken out, the strict no-answer check still holds for everything else
    expectNoAnswer(withoutClue(started.body.state), cards);

    // the pin holds the text, beside the card text it already pinned
    const pins = runPins(db, runId);
    expect(pins[firstId].clue).toBe(CLUE[wordOf(firstId)]);
    expect(pins[secondId].clue).toBe(CLUE[wordOf(secondId)]);
    expect(pins[firstId].word).toBe(wordOf(firstId));

    // a re-import during the open round changes the live row only: the round keeps the text it was started with
    db.prepare('UPDATE spelling_cards SET clue = ? WHERE archived = 0').run(NEXT);
    const resumed = await kid1.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current.clue).toBe(CLUE[wordOf(firstId)]);
    const reread = await kid1.get(`/api/spelling/runs/${runId}`);
    expect(reread.body).toEqual(resumed.body.state);
    expect(JSON.stringify(reread.body)).not.toContain(NEXT);

    // answering moves on to the next card's own pinned text, and a replay repeats the same state — clue included
    const first = await kid1.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: current.promptId, answer: wordOf(firstId) });
    expect(first.status).toBe(200);
    expect(first.body.state.current.clue).toBe(CLUE[wordOf(secondId)]);
    const replay = await kid1.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: current.promptId, answer: wordOf(firstId) });
    expect(replay.body.attempt).toEqual({ ...first.body.attempt, replayed: true });
    expect(replay.body.state).toEqual(first.body.state);

    const last = await kid1.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: first.body.state.current.promptId, answer: wordOf(secondId) });
    expect(last.body.state.current).toBeNull();
    const completed = await kid1.post(`/api/spelling/runs/${runId}/complete`);
    expect(completed.status).toBe(200);
    // a finished round, its result and its state carry no explanation at all
    expect(JSON.stringify(completed.body)).not.toContain('"clue"');
    const finished = await kid1.get(`/api/spelling/runs/${runId}`);
    expect(finished.body).toMatchObject({ finished: true, current: null, result: completed.body.result });
    expect(JSON.stringify(finished.body)).not.toContain('"clue"');
    for (const text of [CLUE.Haus, CLUE.Berg, NEXT]) expect(JSON.stringify(finished.body)).not.toContain(text);

    // a new round pins what the bank carries now — same card ids, same revision, the new text
    const fresh = await kid2.post('/api/spelling/runs');
    expect(fresh.status).toBe(201);
    expect(fresh.body.state.current.clue).toBe(NEXT);
    expect(runRevision(db, fresh.body.state.run.id)).toBe(runRevision(db, runId));
    expect(runPins(db, fresh.body.state.run.id)[runCardIds(db, fresh.body.state.run.id)[0]].clue).toBe(NEXT);
  });

  it('answers clue: null for a card without one and grades exactly like the same card with one', async () => {
    // The same word twice, once with an explanation and once without: everything that decides the answer must agree.
    const play = async (clue) => {
      const { app } = makeApp([card('Haus', 'Ein Satz mit Haus.', clue)], { rendered: [card('Haus')] });
      const kid = await login(app, 'kid1');
      const started = await kid.post('/api/spelling/runs');
      const runId = started.body.state.run.id;
      const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`)
        .send({ promptId: started.body.state.current.promptId, answer: 'Hausx' });
      return { started: started.body.state, verdict: attempt.body.attempt, state: attempt.body.state };
    };
    const hinted = await play('Ein Gebäude, in dem Menschen wohnen.');
    const bare = await play(null);

    expect(hinted.started.current.clue).toBe('Ein Gebäude, in dem Menschen wohnen.');
    expect(bare.started.current.clue).toBeNull();
    expect(JSON.stringify(bare.started)).toContain('"clue":null');

    // the verdict is the same in both rounds: the explanation is no input of grading, segments or the schedule. Only the
    // prompt id differs, because every run keys its own occurrences.
    const { promptId: hintedPromptId, ...hintedVerdict } = hinted.verdict;
    const { promptId: barePromptId, ...bareVerdict } = bare.verdict;
    expect(hintedPromptId).toEqual(expect.any(String));
    expect(barePromptId).toEqual(expect.any(String));
    expect(hintedVerdict).toEqual(bareVerdict);
    expect(hinted.verdict).toMatchObject({ correct: false, expected: 'Haus', firstDifference: 4, differences: [4], strength: 1 });
    expect(hinted.verdict.segments).toEqual([{ kind: 'extra', a: [4, 5], b: [4, 4] }]);
    // and the state the attempt leads to differs only in that one text (the start timestamps are the test's own clocks)
    const withoutStart = (state) => ({ ...state, run: { ...state.run, startedAt: null } });
    expect(withoutStart(withoutClue(hinted.state))).toEqual(withoutStart(bare.state));
  });

  it('keeps a run resumable and reports a missing pinned card without skipping it', async () => {
    const cards = [card('Haus'), card('Schule')];
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    const runId = started.body.state.run.id;
    const cardId = runCardIds(db, runId)[0];
    const initialPromptId = started.body.state.current.promptId;
    db.prepare('DELETE FROM spelling_cards WHERE card_id = ?').run(cardId);

    const summary = await kid.get('/api/spelling/summary');
    expect(summary.body).toMatchObject({ bank: { published: true, words: 1 }, canStart: true, openRun: { id: runId } });
    const resumed = await kid.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current).toBeNull();
    expect(resumed.body.state.promptError).toBe('card_missing');
    expectNoAnswer(resumed.body, cards);
    expect(attemptCount(db, runId)).toBe(0);

    const staleCardSubmission = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: initialPromptId, answer: words.get(cardId) });
    expect(staleCardSubmission.status).toBe(409);
    expect(staleCardSubmission.body).toEqual({ error: 'card_not_found' });
    expect(attemptCount(db, runId)).toBe(0);
  });

  it('admin assigns two different scopes and each learner starts only in their own', async () => {
    const cards = [
      { ...card('Haus'), category: 'Klasse 1' }, { ...card('Tisch'), category: 'Klasse 1' },
      { ...card('Berg'), category: 'Klasse 4' }, { ...card('Fluss'), category: 'Klasse 4' },
    ];
    const { db, app, words } = makeApp(cards);
    const admin = await adminAgent(app);
    const kid1 = await login(app, 'kid1');
    const kid2 = await login(app, 'kid2');
    const kid1Id = userId(db, 'kid1');
    const kid2Id = userId(db, 'kid2');

    const first = await admin.patch(`/api/admin/users/${kid1Id}`).send({ spellingScope: { categories: ['Klasse 1'] } });
    expect(first.status).toBe(200);
    expect(first.body.user.spellingScope).toEqual({ categories: ['Klasse 1'], focusCardIds: null });
    expect((await admin.patch(`/api/admin/users/${kid2Id}`).send({ spellingScope: { categories: ['Klasse 4'] } })).status).toBe(200);

    // The catalog the picker shows is admin-only: it names the bank's words' categories.
    expect((await admin.get('/api/admin/spelling/categories')).body).toEqual({
      categories: [{ category: 'Klasse 1', words: 2 }, { category: 'Klasse 4', words: 2 }],
    });
    expect((await kid1.get('/api/admin/spelling/categories')).status).toBe(403);

    // A scope in the request body is not a request filter: each learner is offered only their own selection.
    const started = await kid1.post('/api/spelling/runs').send({ spellingScope: { categories: ['Klasse 4'] } });
    expect(started.status).toBe(201);
    const kid1Words = runCardIds(db, started.body.state.run.id).map((id) => words.get(id)).sort();
    expect(kid1Words).toEqual(['Haus', 'Tisch']);
    expect(storedCategories(db, kid1Id)).toBe('["Klasse 1"]');

    const second = await kid2.post('/api/spelling/runs');
    expect(second.status).toBe(201);
    expect(runCardIds(db, second.body.state.run.id).map((id) => words.get(id)).sort()).toEqual(['Berg', 'Fluss']);
    expect(runCardIds(db, started.body.state.run.id)).not.toEqual(runCardIds(db, second.body.state.run.id));
  });

  it('scoped summaries distinguish empty from caught up and leak no answers', async () => {
    const cards = [
      { ...card('Haus'), category: 'Klasse 1' }, { ...card('Tisch'), category: 'Klasse 1' },
      { ...card('Berg'), category: 'Klasse 4' },
    ];
    const { db, app } = makeApp(cards);
    const admin = await adminAgent(app);
    const kid = await login(app, 'kid1');
    const kidId = userId(db, 'kid1');

    await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Klasse 1'] } });
    const scoped = await kid.get('/api/spelling/summary');
    expect(scoped.body).toEqual({
      bank: { published: true, words: 3 }, scope: { words: 2, categoryCount: 1, focusCount: null },
      due: 0, fresh: 2, openRun: null, canStart: true, reason: null,
    });
    // Counts and states only: no bank word, no category label, no card id, no prompt.
    const json = JSON.stringify(scoped.body);
    for (const text of ['Haus', 'Tisch', 'Berg', 'Klasse 1', 'Klasse 4',
      spellingCardId({ locale: 'de-AT', word: 'Haus' })]) expect(json).not.toContain(text);

    // An explicit empty selection is a state of its own: nothing may start and nothing falls back to the bank.
    expect((await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: [] } })).body.user.spellingScope.categories)
      .toEqual([]);
    expect((await kid.get('/api/spelling/summary')).body).toEqual({
      bank: { published: true, words: 3 }, scope: { words: 0, categoryCount: 0, focusCount: null },
      due: 0, fresh: 0, openRun: null, canStart: false, reason: 'no_scope_words',
    });
    const refused = await kid.post('/api/spelling/runs');
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: 'no_scope_words' });
    expect(runCountOf(db, kidId)).toBe(0);

    // A stored category that is no longer live stays stored, keeps the reason and never widens the pool.
    db.prepare(`UPDATE users SET spelling_categories = '["Klasse 9"]' WHERE id = ?`).run(kidId);
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({
      scope: { words: 0, categoryCount: 1, focusCount: null }, due: 0, fresh: 0, canStart: false, reason: 'no_scope_words',
    });
    expect((await kid.post('/api/spelling/runs')).body).toEqual({ error: 'no_scope_words' });
    expect(runCountOf(db, kidId)).toBe(0);
    expect(storedCategories(db, kidId)).toBe('["Klasse 9"]');

    // Caught up is a different state: a live selection with nothing due.
    await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Klasse 4'] } });
    db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
                VALUES (?, ?, 1, '2999-01-01', 'x', 'x')`).run(kidId, spellingCardId({ locale: 'de-AT', word: 'Berg' }));
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({
      scope: { words: 1, categoryCount: 1, focusCount: null }, due: 0, fresh: 0, canStart: false, reason: 'nothing_due',
    });

    // With no live bank at all, that reason wins over the selection.
    db.prepare('UPDATE spelling_cards SET archived = 1, archived_at = ?').run(STAMP);
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({ bank: { published: false, words: 0 }, reason: 'no_bank' });
  });

  it('a narrower scope resumes the same prompt and applies only to the next round', async () => {
    const cards = [
      { ...card('Haus'), category: 'Klasse 1' }, { ...card('Tisch'), category: 'Klasse 1' },
      { ...card('Berg'), category: 'Klasse 4' }, { ...card('Fluss'), category: 'Klasse 4' },
    ];
    const { db, app, words } = makeApp(cards);
    const admin = await adminAgent(app);
    const kid = await login(app, 'kid1');
    const kidId = userId(db, 'kid1');

    await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Klasse 1', 'Klasse 4'] } });
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const promptId = started.body.state.current.promptId;
    const order = runCardIds(db, runId);
    expect(order).toHaveLength(4);
    const revision = db.prepare('SELECT bank_revision FROM spelling_runs WHERE id = ?').pluck().get(runId);

    // Narrowed to nothing while the round is open: the run is neither re-pinned, re-scoped nor ended.
    await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: [] } });
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({
      scope: { words: 0, categoryCount: 0 }, due: 0, fresh: 0, openRun: { id: runId }, canStart: true, reason: null,
    });
    expect((await kid.get(`/api/spelling/runs/${runId}`)).body.current.promptId).toBe(promptId);
    const resumed = await kid.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.created).toBe(false);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current.promptId).toBe(promptId);
    expect(runCardIds(db, runId)).toEqual(order);
    expect(db.prepare('SELECT bank_revision FROM spelling_runs WHERE id = ?').pluck().get(runId)).toBe(revision);
    expect(runCountOf(db, kidId)).toBe(1);

    // Every prompt is still served from the pins, and answering moves the schedule as usual.
    let state = resumed.body.state;
    for (const cardId of order) {
      expect(state.current).not.toBeNull();
      const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`)
        .send({ promptId: state.current.promptId, answer: words.get(cardId) });
      expect(attempt.status).toBe(200);
      expect(attempt.body.attempt.correct).toBe(true);
      state = attempt.body.state;
    }
    expect(state.current).toBeNull();
    expect((await kid.post(`/api/spelling/runs/${runId}/complete`)).body.replayed).toBe(false);

    // The next new round obeys the narrowed selection: none at all means none, never the whole bank.
    const blocked = await kid.post('/api/spelling/runs');
    expect(blocked.status).toBe(409);
    expect(blocked.body).toEqual({ error: 'no_scope_words' });
    expect(runCountOf(db, kidId)).toBe(1);

    // Widening reuses the schedules the round stored: seen words are never fresh, and only due ones are selected.
    await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Klasse 4'] } });
    expect((await kid.get('/api/spelling/summary')).body).toMatchObject({
      scope: { words: 2, categoryCount: 1, focusCount: null }, due: 0, fresh: 0, canStart: false, reason: 'nothing_due',
    });
    const fourth = order.filter((cardId) => words.get(cardId) === 'Berg' || words.get(cardId) === 'Fluss');
    db.prepare(`UPDATE spelling_progress SET due_day = '2020-01-01' WHERE user_id = ? AND card_id IN (?, ?)`)
      .run(kidId, ...fourth);
    const next = await kid.post('/api/spelling/runs');
    expect(next.status).toBe(201);
    expect(runCardIds(db, next.body.state.run.id).sort()).toEqual(fourth.sort());
  });

  it('an archived-only focus never falls back to the wider bank', async () => {
    const cards = [
      { ...card('Haus'), category: 'Klasse 1' }, { ...card('Tisch'), category: 'Klasse 1' },
      { ...card('Berg'), category: 'Klasse 4' },
    ];
    const { db, app } = makeApp(cards);
    const admin = await adminAgent(app);
    const kid = await login(app, 'kid1');
    const kidId = userId(db, 'kid1');
    const haus = spellingCardId({ locale: 'de-AT', word: 'Haus' });
    const summary = async () => (await kid.get('/api/spelling/summary')).body;

    // One focused word and no level restriction: exactly that word is offered, one prompt for the round.
    const set = await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { focusCardIds: [haus] } });
    expect(set.status).toBe(200);
    expect(set.body.user.spellingScope).toEqual({ categories: null, focusCardIds: [haus] });
    expect(set.body.spellingFocusCards).toEqual([{ cardId: haus, locale: 'de-AT', word: 'Haus', category: 'Klasse 1', live: true }]);
    expect(await summary()).toEqual({
      bank: { published: true, words: 3 }, scope: { words: 1, categoryCount: null, focusCount: 1 },
      due: 0, fresh: 1, openRun: null, canStart: true, reason: null,
    });
    expectNoAnswer(await summary(), cards);
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    expect(runCardIds(db, runId)).toEqual([haus]);
    const answered = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: started.body.state.current.promptId, answer: 'Haus' });
    expect(answered.body.attempt.correct).toBe(true);
    expect(answered.body.state.current).toBeNull();
    expect((await kid.post(`/api/spelling/runs/${runId}/complete`)).status).toBe(200);

    // Live focus, nothing due: caught up, not empty.
    expect(await summary()).toMatchObject({ scope: { words: 1, focusCount: 1 }, due: 0, fresh: 0, canStart: false, reason: 'nothing_due' });

    // The one focused word leaves the bank while two other live words remain: no round, and no fallback to them.
    db.prepare('UPDATE spelling_cards SET archived = 1, archived_at = ? WHERE card_id = ?').run(STAMP, haus);
    expect(await summary()).toEqual({
      bank: { published: true, words: 2 }, scope: { words: 0, categoryCount: null, focusCount: 1 },
      due: 0, fresh: 0, openRun: null, canStart: false, reason: 'no_scope_words',
    });
    const refused = await kid.post('/api/spelling/runs');
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: 'no_scope_words' });
    expect(runCountOf(db, kidId)).toBe(1);

    // The stored id is kept and still saveable; the readback names the word and says it is no longer live.
    const kept = await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { focusCardIds: [haus] } });
    expect(kept.status).toBe(200);
    expect(kept.body.spellingFocusCards).toEqual([{ cardId: haus, locale: 'de-AT', word: 'Haus', category: 'Klasse 1', live: false }]);

    // Republishing the same locale and word returns the same id: membership returns with the old schedule, never as fresh.
    db.prepare('UPDATE spelling_cards SET archived = 0, archived_at = NULL WHERE card_id = ?').run(haus);
    expect(await summary()).toMatchObject({ scope: { words: 1, focusCount: 1 }, due: 0, fresh: 0, canStart: false, reason: 'nothing_due' });
    expect(progressOf(db, kidId, haus).due_day > '2026-09-03').toBe(true);
    db.prepare("UPDATE spelling_progress SET due_day = '2020-01-01' WHERE user_id = ? AND card_id = ?").run(kidId, haus);
    const next = await kid.post('/api/spelling/runs');
    expect(next.status).toBe(201);
    expect(runCardIds(db, next.body.state.run.id)).toEqual([haus]);
    expect(runCountOf(db, kidId)).toBe(2);
  });
});
