import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import {
  SpellingError, completeRun, currentBankRevision, endRunEarly, promptIdOf, roundState, startRun, submitAttempt,
} from '../src/spelling/runs.js';

const TODAY = '2026-09-29';
const NOW = new Date('2026-09-29T10:00:00Z');
const TOMORROW = '2026-09-30';
const STAMP = '2026-09-01T08:00:00.000Z';

const idOf = (db, username) => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);
const attemptCount = (db, runId) => db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE run_id = ?').pluck().get(runId);
const progressOf = (db, userId, cardId) => db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?')
  .get(userId, cardId);

function setup() {
  const db = openMemoryDb();
  seedUsers(db);
  return { db, kid1: idOf(db, 'kid1'), kid2: idOf(db, 'kid2') };
}

function addCard(db, word, { locale = 'de-AT', exampleSentence = `Satz mit ${word}.`, category = 'Nomen' } = {}) {
  const cardId = spellingCardId({ locale, word });
  db.prepare(`INSERT INTO spelling_cards
              (card_id, locale, word, example_sentence, category, archived, created_at, archived_at)
              VALUES (?, ?, ?, ?, ?, 0, ?, NULL)`)
    .run(cardId, locale, word, exampleSentence, category, STAMP);
  return cardId;
}

function setProgress(db, userId, cardId, { strength = 1, dueDay = TODAY } = {}) {
  db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT (user_id, card_id) DO UPDATE
              SET strength = excluded.strength, due_day = excluded.due_day, updated_at = excluded.updated_at`)
    .run(userId, cardId, strength, dueDay, STAMP, STAMP);
  return cardId;
}

function addDueCard(db, userId, word, options = {}) {
  return setProgress(db, userId, addCard(db, word, options), options);
}

/** Answer the prompt the round is waiting for now. */
function answer(db, userId, runId, text, now = NOW) {
  return submitAttempt(db, userId, { runId, promptId: roundState(db, userId, runId).promptId, answer: text, now });
}

function errorCode(fn) {
  try {
    fn();
  } catch (error) {
    if (error instanceof SpellingError) return error.code;
    throw error;
  }
  return null;
}

describe('spelling runs and scheduling', () => {
  it('a correct first attempt advances one rung on the calendar ladder', () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Haus', { strength: 2, dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    const result = answer(db, kid1, run.id, 'Haus');
    expect(result).toMatchObject({ firstAttempt: true, correct: true, replayed: false, strength: 3, dueDay: '2026-10-06' });
    expect(progressOf(db, kid1, cardId)).toEqual({ strength: 3, due_day: '2026-10-06' });
  });

  it('a correct first attempt at strength five keeps strength five', () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Berg', { strength: 5, dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    const result = answer(db, kid1, run.id, 'Berg');
    expect(result).toMatchObject({ replayed: false, strength: 5, dueDay: '2026-10-29' });
  });

  it('a miss resets a strength-five word to one and makes it due the next calendar day', () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Schule', { strength: 5, dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    const result = answer(db, kid1, run.id, 'Schuhle');
    expect(result).toMatchObject({ firstAttempt: true, correct: false, replayed: false, strength: 1, dueDay: TOMORROW });
    expect(progressOf(db, kid1, cardId)).toEqual({ strength: 1, due_day: TOMORROW });
  });

  it('a 23:50 Amsterdam answer is due the next Amsterdam day, not today twice', () => {
    const { db, kid1 } = setup();
    const late = new Date('2026-07-15T21:50:00Z'); // 23:50 CEST
    const cardId = addDueCard(db, kid1, 'Nacht', { strength: 3, dueDay: '2026-07-15' });
    const run = startRun(db, kid1, { now: late });
    const result = answer(db, kid1, run.id, 'Nachtt', late);
    expect(result).toMatchObject({ strength: 1, dueDay: '2026-07-16' });
  });

  it('a miss returns after at least five intervening cards', () => {
    const { db, kid1 } = setup();
    const cardIds = Array.from({ length: 10 }, (_, i) => addDueCard(db, kid1, `Wort${i}`, { dueDay: TODAY }));
    const run = startRun(db, kid1, { now: NOW });
    expect(run.cardIds).toHaveLength(10);
    const missed = run.cardIds[0];
    const result = answer(db, kid1, run.id, 'falsch');
    expect(result.queue).toHaveLength(10);
    expect(result.queue.indexOf(missed)).toBe(5);
    expect(cardIds).toContain(missed);
  });

  it('drops the retry of a miss on the final card and leaves the word due tomorrow', () => {
    const { db, kid1 } = setup();
    const words = ['Anker', 'Balken', 'Computer', 'Dach', 'Esel', 'Fahrrad'];
    for (const word of words) addDueCard(db, kid1, word, { dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    expect(run.cardIds).toHaveLength(6);
    for (let i = 0; i < 5; i += 1) {
      const card = run.cards.find((entry) => entry.cardId === run.cardIds[i]);
      answer(db, kid1, run.id, card.word);
    }
    const last = run.cards.find((entry) => entry.cardId === run.cardIds[5]);
    const result = answer(db, kid1, run.id, `${last.word}x`, new Date('2026-09-29T10:05:00Z'));
    expect(result).toMatchObject({ firstAttempt: true, correct: false, strength: 1, dueDay: TOMORROW, queue: [] });
    expect(roundState(db, kid1, run.id).current).toBeNull();
    expect(progressOf(db, kid1, last.cardId)).toEqual({ strength: 1, due_day: TOMORROW });
    expect(attemptCount(db, run.id)).toBe(6);
    expect(completeRun(db, kid1, run.id, { now: new Date('2026-09-29T10:06:00Z') })).toMatchObject({ outcome: 'completed' });
  });

  it('a retry is unscored: it never changes strength or due day, and there is exactly one', () => {
    const { db, kid1 } = setup();
    const words = ['Apfel', 'Birne', 'Ceder', 'Dattel', 'Eiche', 'Fichte'];
    for (const word of words) addDueCard(db, kid1, word, { strength: 2, dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    const cardId = run.cardIds[0];
    const targetWord = run.cards.find((card) => card.cardId === cardId).word;
    const first = answer(db, kid1, run.id, `${targetWord}x`);
    expect(first).toMatchObject({ firstAttempt: true, correct: false, replayed: false, strength: 1, dueDay: TOMORROW });

    for (let i = 1; i < 6; i += 1) {
      const state = roundState(db, kid1, run.id);
      const card = run.cards.find((entry) => entry.cardId === state.current);
      answer(db, kid1, run.id, card.word);
    }
    const retryState = roundState(db, kid1, run.id);
    expect(retryState.current).toBe(cardId);

    const second = submitAttempt(db, kid1, {
      runId: run.id, promptId: retryState.promptId, answer: targetWord, now: new Date('2026-09-29T10:01:00Z'),
    });
    expect(second).toMatchObject({ firstAttempt: false, correct: true, replayed: false, strength: 1, dueDay: TOMORROW });
    expect(second.attemptId).not.toBe(first.attemptId);

    const third = submitAttempt(db, kid1, {
      runId: run.id, promptId: retryState.promptId, answer: targetWord, now: new Date('2026-09-29T10:02:00Z'),
    });
    expect(third).toMatchObject({ firstAttempt: false, correct: true, replayed: true, strength: 1, dueDay: TOMORROW, queue: second.queue });
    expect(attemptCount(db, run.id)).toBe(7);
    expect(progressOf(db, kid1, cardId)).toEqual({ strength: 1, due_day: TOMORROW });
  });

  it('replaying an earlier attempt preserves its schedule after another run updates progress', () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Wolke', { strength: 2, dueDay: TODAY });
    const firstRun = startRun(db, kid1, { now: NOW });
    const first = answer(db, kid1, firstRun.id, 'Wolke');
    completeRun(db, kid1, firstRun.id, { now: NOW });

    addCard(db, 'Regen');
    db.prepare('UPDATE spelling_progress SET due_day = ? WHERE user_id = ? AND card_id = ?').run(TODAY, kid1, cardId);
    const secondRun = startRun(db, kid1, { now: NOW });
    const later = answer(db, kid1, secondRun.id, 'Wolke');
    const replay = submitAttempt(db, kid1, {
      runId: firstRun.id, promptId: promptIdOf(firstRun.id, cardId, 1), answer: 'Wolke', now: NOW,
    });

    expect(first).toMatchObject({ strength: 3, dueDay: '2026-10-06' });
    expect(later).toMatchObject({ strength: 4, dueDay: '2026-10-13' });
    expect(replay).toMatchObject({ replayed: true, strength: 3, dueDay: '2026-10-06' });
  });

  it('a replayed submission returns the stored result and schedules nothing twice', () => {
    const { db, kid1 } = setup();
    const words = ['Birne', 'Ceder', 'Dattel', 'Eiche', 'Fichte', 'Ginster'];
    for (const word of words) addDueCard(db, kid1, word, { strength: 4, dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    const cardId = run.cardIds[0];
    const targetWord = run.cards.find((card) => card.cardId === cardId).word;
    const firstPrompt = roundState(db, kid1, run.id).promptId;
    const first = submitAttempt(db, kid1, { runId: run.id, promptId: firstPrompt, answer: `${targetWord}x`, now: NOW });
    const replay = submitAttempt(db, kid1, {
      runId: run.id, promptId: firstPrompt, answer: `${targetWord}x`, now: new Date('2026-09-29T10:01:00Z'),
    });
    expect(replay).toMatchObject({
      firstAttempt: true, correct: false, answer: first.answer, replayed: true,
      strength: 1, dueDay: TOMORROW, queue: first.queue,
    });
    expect(attemptCount(db, run.id)).toBe(1);
    expect(progressOf(db, kid1, cardId)).toEqual({ strength: 1, due_day: TOMORROW });

    for (let i = 1; i < 6; i += 1) {
      const state = roundState(db, kid1, run.id);
      const card = run.cards.find((entry) => entry.cardId === state.current);
      answer(db, kid1, run.id, card.word);
    }
    const retryPrompt = roundState(db, kid1, run.id).promptId;
    expect(roundState(db, kid1, run.id).current).toBe(cardId);

    const retry = submitAttempt(db, kid1, {
      runId: run.id, promptId: retryPrompt, answer: targetWord, now: new Date('2026-09-29T10:02:00Z'),
    });
    const retryReplay = submitAttempt(db, kid1, {
      runId: run.id, promptId: retryPrompt, answer: targetWord, now: new Date('2026-09-29T10:03:00Z'),
    });
    expect(retryReplay).toMatchObject({
      firstAttempt: false, correct: true, answer: retry.answer, replayed: true,
      strength: 1, dueDay: TOMORROW, queue: retry.queue,
    });
    expect(attemptCount(db, run.id)).toBe(7);
    expect(progressOf(db, kid1, cardId)).toEqual({ strength: 1, due_day: TOMORROW });
  });
});

describe('spelling run ownership and lifecycle', () => {
  it('refuses a foreign run and a foreign card without writing anything', () => {
    const { db, kid1, kid2 } = setup();
    const cardId = addDueCard(db, kid1, 'Tisch', { strength: 2, dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    const promptId = roundState(db, kid1, run.id).promptId;
    expect(errorCode(() => submitAttempt(db, kid2, { runId: run.id, promptId, answer: 'Tisch', now: NOW })))
      .toBe('run_not_found');
    expect(errorCode(() => submitAttempt(db, kid1, { runId: run.id, promptId: 'not-in-this-run', answer: 'x', now: NOW })))
      .toBe('prompt_stale');
    expect(attemptCount(db, run.id)).toBe(0);
    expect(progressOf(db, kid1, cardId)).toEqual({ strength: 2, due_day: TODAY });
  });

  it('starts a six-card round when only fresh words are available', () => {
    const { db, kid1 } = setup();
    for (let i = 0; i < 10; i += 1) addCard(db, `Frisch${i}`);
    const run = startRun(db, kid1, { now: NOW });
    expect(run.cardIds).toHaveLength(6);
    expect(db.prepare('SELECT COUNT(*) FROM spelling_progress WHERE user_id = ?').pluck().get(kid1)).toBe(0);
  });

  it('resumes the open run after the bank changes', () => {
    const { db, kid1 } = setup();
    addDueCard(db, kid1, 'Stuhl');
    const first = startRun(db, kid1, { now: NOW });
    const resumed = startRun(db, kid1, { now: new Date('2026-09-29T11:00:00Z') });
    expect(resumed.id).toBe(first.id);
    expect(resumed.cardIds).toEqual(first.cardIds);

    const before = currentBankRevision(db);
    addCard(db, 'Lampe');
    expect(currentBankRevision(db)).not.toBe(before);
    const changed = startRun(db, kid1, { now: new Date('2026-09-29T12:00:00Z') });
    expect(changed.id).toBe(first.id);
    expect(changed.bankRevision).toBe(first.bankRevision);
    expect(changed.cards).toEqual(first.cards);
  });

  it('records a completed run once, even when finishing is repeated', () => {
    const { db, kid1 } = setup();
    addDueCard(db, kid1, 'Fenster');
    const run = startRun(db, kid1, { now: NOW });
    answer(db, kid1, run.id, 'Fenster');
    const completed = completeRun(db, kid1, run.id, { now: new Date('2026-09-29T11:00:00Z') });
    const repeated = completeRun(db, kid1, run.id, { now: new Date('2026-09-29T12:00:00Z') });
    const ended = endRunEarly(db, kid1, run.id, { now: new Date('2026-09-29T13:00:00Z') });
    expect(completed).toMatchObject({ outcome: 'completed', finishedAt: '2026-09-29T11:00:00.000Z' });
    expect(repeated).toEqual(completed);
    expect(ended).toEqual(completed);
  });

  it('records an early end once and credits nothing further', () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Blume', { strength: 2, dueDay: TODAY });
    const run = startRun(db, kid1, { now: NOW });
    const promptId = roundState(db, kid1, run.id).promptId;
    const ended = endRunEarly(db, kid1, run.id, { now: new Date('2026-09-29T11:00:00Z') });
    const repeated = endRunEarly(db, kid1, run.id, { now: new Date('2026-09-29T12:00:00Z') });
    expect(ended).toMatchObject({ outcome: 'ended_early', finishedAt: '2026-09-29T11:00:00.000Z' });
    expect(repeated).toEqual(ended);
    expect(progressOf(db, kid1, cardId)).toEqual({ strength: 2, due_day: TODAY });
    expect(errorCode(() => submitAttempt(db, kid1, { runId: run.id, promptId, answer: 'Blume', now: NOW })))
      .toBe('run_finished');
    expect(attemptCount(db, run.id)).toBe(0);
  });

  it('refuses a round with zero available cards with a clear reason', () => {
    const { db, kid1 } = setup();
    expect(errorCode(() => startRun(db, kid1, { now: NOW }))).toBe('no_cards');
    const seen = addDueCard(db, kid1, 'Wolke', { dueDay: '2026-10-30' });
    expect(errorCode(() => startRun(db, kid1, { now: NOW }))).toBe('no_cards');
    expect(progressOf(db, kid1, seen)).toEqual({ strength: 1, due_day: '2026-10-30' });
  });

  it('reports the run state from stored attempts, including a pending retry', () => {
    const { db, kid1 } = setup();
    const words = ['Garten', 'Haus', 'Insel', 'Jacke', 'Keller', 'Lampe'];
    for (const word of words) addDueCard(db, kid1, word);
    const run = startRun(db, kid1, { now: NOW });
    const cardId = run.cardIds[0];
    answer(db, kid1, run.id, 'Gartn');
    const state = roundState(db, kid1, run.id);
    expect(state.queue.indexOf(cardId)).toBe(5);
    expect(state.current).toBe(state.queue[0]);
    expect(state.current).not.toBe(cardId);
    expect(state.cards.find((card) => card.cardId === cardId)).toMatchObject({ cardId, word: run.cards.find((card) => card.cardId === cardId).word });
  });
});
