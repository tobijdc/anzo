// Spelling scoring: a correct first attempt (due or new) pays five once, the cap counts words per learner and Amsterdam
// day, and a completed round is a spelling practice day without touching lessons, practice, XP, streak or course badges.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/index.js';
import { loadContent } from '../src/content/loader.js';
import { seedUsers } from '../src/lib/users.js';
import { awardBadges } from '../src/lib/badges.js';
import { dailyGoalToday, goalWeek, recordDailyGoal, spellingXpOnDay } from '../src/lib/activity.js';
import { familyBoard } from '../src/lib/board.js';
import { spellingCardId } from '../src/spelling/cards.js';
import {
  completeRun, endRunEarly, roundState, startRun, submitAttempt,
} from '../src/spelling/runs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const content = loadContent({ contentDir: path.resolve(here, '../../content') });
const TODAY = '2026-09-29';
const NOW = new Date('2026-09-29T10:00:00Z');
const STAMP = '2026-09-01T08:00:00.000Z';

const idOf = (db, username) => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);
const userOf = (db, id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const count = (db, table, where = '1 = 1', ...args) => db.prepare(`SELECT COUNT(*) FROM ${table} WHERE ${where}`).pluck().get(...args);
const awardCount = (db, userId) => count(db, 'spelling_attempts', 'user_id = ? AND awarded_day IS NOT NULL', userId);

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
function submitPrompt(db, userId, runId, text, now = NOW) {
  return submitAttempt(db, userId, { runId, promptId: roundState(db, userId, runId).promptId, answer: text, now });
}

function answerRun(db, userId, run, now = NOW) {
  answerWithoutCompleting(db, userId, run, now);
  return completeRun(db, userId, run.id, { now });
}

/** Answer the prompt the round is waiting for until the queue is empty, without finishing it. */
function answerWithoutCompleting(db, userId, run, now = NOW) {
  const words = new Map(run.cards.map((card) => [card.cardId, card.word]));
  for (;;) {
    const state = roundState(db, userId, run.id);
    if (!state.current) break;
    submitAttempt(db, userId, { runId: run.id, promptId: state.promptId, answer: words.get(state.current), now });
  }
  return run;
}

/** Answer every prompt, first attempts and retries alike, with a wrong word. */
function answerRunWrong(db, userId, run, now = NOW) {
  const words = new Map(run.cards.map((card) => [card.cardId, card.word]));
  for (;;) {
    const state = roundState(db, userId, run.id);
    if (!state.current) break;
    submitAttempt(db, userId, { runId: run.id, promptId: state.promptId, answer: `${words.get(state.current)}x`, now });
  }
  return completeRun(db, userId, run.id, { now });
}

describe('spelling scoring', () => {
  it('a due first-attempt correct word earns five and moves no course gamification', () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Haus');
    const run = startRun(db, kid1, { now: NOW });
    const answer = submitPrompt(db, kid1, run.id, 'Haus');
    expect(answer).toMatchObject({ firstAttempt: true, correct: true, eligible: true, awardedDay: null });

    const result = completeRun(db, kid1, run.id, { now: NOW });
    expect(result).toMatchObject({
      outcome: 'completed', points: 5, practiceDay: TODAY,
      awards: [{ attemptId: answer.attemptId, cardId, day: TODAY, points: 5 }],
    });
    expect(awardCount(db, kid1)).toBe(1);
    // The spelling score is the daily goal's, not the course's: no XP, streak, badge, lesson or practice row moves.
    expect(db.prepare('SELECT xp, streak_current, streak_best, last_active_date FROM user_stats WHERE user_id = ?').get(kid1))
      .toEqual({ xp: 0, streak_current: 0, streak_best: 0, last_active_date: null });
    expect(count(db, 'lesson_completions', 'user_id = ?', kid1)).toBe(0);
    expect(count(db, 'practice_sessions', 'user_id = ?', kid1)).toBe(0);
    expect(count(db, 'user_badges', 'user_id = ?', kid1)).toBe(0);
    expect(dailyGoalToday(db, userOf(db, kid1), NOW)).toMatchObject({ xp: 5, reached: false });
  });

  it('a new word answered correctly on its first attempt earns five', () => {
    const { db, kid1 } = setup();
    const cardId = addCard(db, 'Haus');
    const run = startRun(db, kid1, { now: NOW });
    const answer = submitPrompt(db, kid1, run.id, 'Haus');
    expect(answer).toMatchObject({ firstAttempt: true, correct: true, eligible: true, awardedDay: null });

    const result = completeRun(db, kid1, run.id, { now: NOW });
    expect(result).toMatchObject({
      outcome: 'completed', points: 5, practiceDay: TODAY,
      awards: [{ attemptId: answer.attemptId, cardId, day: TODAY, points: 5 }],
    });
    expect(awardCount(db, kid1)).toBe(1);
    expect(spellingXpOnDay(db, kid1, TODAY)).toBe(5);
  });

  it('a first round of six new words earns thirty points', () => {
    const { db, kid1 } = setup();
    const cardIds = Array.from({ length: 6 }, (_, i) => addCard(db, `Frisch${i}`));
    const result = answerRun(db, kid1, startRun(db, kid1, { now: NOW }));

    expect(result).toMatchObject({ outcome: 'completed', points: 30, practiceDay: TODAY });
    expect(result.awards.map((award) => award.cardId).sort()).toEqual([...cardIds].sort());
    expect(awardCount(db, kid1)).toBe(6);
    expect(familyBoard(db, { viewerId: kid1, now: NOW, view: 'spelling' }).members)
      .toEqual([expect.objectContaining({ xp: 30, daysPractised: 1 })]);
  });

  it('a miss and its retry earn nothing, while the new words answered first time do', () => {
    const { db, kid1 } = setup();
    for (let i = 0; i < 6; i += 1) addCard(db, `Frisch${i}`);
    const run = startRun(db, kid1, { now: NOW });
    const missed = run.cardIds[0];
    const missedWord = run.cards.find((card) => card.cardId === missed).word;
    const first = submitPrompt(db, kid1, run.id, `${missedWord}x`);
    expect(first).toMatchObject({ firstAttempt: true, correct: false, eligible: false, awardedDay: null });

    // Answer the five intervening cards right; the miss then returns as the one unscored retry.
    for (let i = 0; i < 5; i += 1) {
      const state = roundState(db, kid1, run.id);
      const word = run.cards.find((card) => card.cardId === state.current).word;
      submitPrompt(db, kid1, run.id, word);
    }
    expect(roundState(db, kid1, run.id).current).toBe(missed);
    const retry = submitPrompt(db, kid1, run.id, missedWord);
    expect(retry).toMatchObject({ firstAttempt: false, correct: true, eligible: false, awardedDay: null });

    const result = completeRun(db, kid1, run.id, { now: NOW });
    expect(result.awards.map((award) => award.cardId)).not.toContain(missed);
    expect(result.awards).toHaveLength(5);
    expect(result.points).toBe(25); // the five other new words, never the miss or its retry
  });

  it('a round mixing new and due words awards for both', () => {
    const { db, kid1 } = setup();
    const due = Array.from({ length: 6 }, (_, i) => addDueCard(db, kid1, `Alt${i}`));
    const fresh = Array.from({ length: 3 }, (_, i) => addCard(db, `Neu${i}`));
    const run = startRun(db, kid1, { now: NOW });
    expect(run.cardIds).toEqual(expect.arrayContaining([...due, ...fresh]));

    const result = answerRun(db, kid1, run);
    expect(result.points).toBe(45);
    expect(result.awards.map((award) => award.cardId).sort()).toEqual([...due, ...fresh].sort());
  });

  it('caps a learner at ten awarded words a day across two rounds and banks', () => {
    const { db, kid1 } = setup();
    const firstCards = Array.from({ length: 8 }, (_, i) => addDueCard(db, kid1, `Wort${i}`));
    const first = answerRun(db, kid1, startRun(db, kid1, { now: NOW }));
    expect(first.awards).toHaveLength(8);
    expect(first.points).toBe(40);

    // Four brand-new words share the same day's allowance: the cap stops the round at its two remaining slots.
    const secondCards = Array.from({ length: 4 }, (_, i) => addCard(db, `Zusatz${i}`));
    const secondAt = new Date('2026-09-29T12:00:00Z');
    const second = answerRun(db, kid1, startRun(db, kid1, { now: secondAt }), secondAt);
    expect(second.awards).toHaveLength(2);
    expect(second.points).toBe(10);
    expect(awardCount(db, kid1)).toBe(10);
    expect(db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE user_id = ? AND awarded_day = ?').pluck().get(kid1, TODAY)).toBe(10);
    expect([...firstCards, ...secondCards].length).toBe(12);
    expect(dailyGoalToday(db, userOf(db, kid1), NOW)).toMatchObject({ xp: 50, reached: true });
  });

  it('gives a second learner an independent daily cap', () => {
    const { db, kid1, kid2 } = setup();
    const cards = Array.from({ length: 12 }, (_, i) => addDueCard(db, kid1, `Wort${i}`));
    const run = answerRun(db, kid1, startRun(db, kid1, { now: NOW }));
    expect(run.awards).toHaveLength(10);
    expect(awardCount(db, kid1)).toBe(10);

    for (const cardId of cards) setProgress(db, kid2, cardId, { dueDay: TODAY });
    const other = answerRun(db, kid2, startRun(db, kid2, { now: NOW }));
    expect(other.awards).toHaveLength(10);
    expect(awardCount(db, kid1)).toBe(10);
    expect(awardCount(db, kid2)).toBe(10);
  });

  it('a replayed completion returns its stored result and awards nothing again', () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Wieder');
    const run = answerRun(db, kid1, startRun(db, kid1, { now: NOW }));
    const replay = completeRun(db, kid1, run.id, { now: new Date('2026-09-30T09:00:00Z') });

    expect(replay).toEqual(run);
    expect(replay).toMatchObject({ points: 5, awards: [{ cardId, day: TODAY }] });
    expect(awardCount(db, kid1)).toBe(1);
  });

  it('two concurrent completion calls settle the run once', async () => {
    const { db, kid1 } = setup();
    const cardId = addDueCard(db, kid1, 'Gleich');
    const run = startRun(db, kid1, { now: NOW });
    submitPrompt(db, kid1, run.id, 'Gleich');

    const [a, b] = await Promise.all([
      Promise.resolve().then(() => completeRun(db, kid1, run.id, { now: NOW })),
      Promise.resolve().then(() => completeRun(db, kid1, run.id, { now: NOW })),
    ]);
    expect(a).toEqual(b);
    expect(a.awards).toHaveLength(1);
    expect(awardCount(db, kid1)).toBe(1);
  });

  it('a completed run with zero awards still marks the spelling practice day, but an early end does not', () => {
    const { db, kid1 } = setup();
    for (let i = 0; i < 6; i += 1) addCard(db, `Frisch${i}`);
    // Every first attempt is a miss, so the round earns nothing but still finishes as a completed round.
    const result = answerRunWrong(db, kid1, startRun(db, kid1, { now: NOW }));
    expect(result).toMatchObject({ awards: [], points: 0, practiceDay: TODAY });
    // Zero points stay below the default goal: the run records the practice day, no goal row claims it was reached.
    expect(count(db, 'daily_goal_days', 'user_id = ?', kid1)).toBe(0);
    expect(familyBoard(db, { viewerId: kid1, now: NOW, view: 'spelling' }).members)
      .toEqual([expect.objectContaining({ xp: 0, daysPractised: 1 })]);

    const ended = startRun(db, kid1, { now: new Date('2026-09-30T10:00:00Z') });
    endRunEarly(db, kid1, ended.id, { now: new Date('2026-09-30T10:01:00Z') });
    expect(count(db, 'daily_goal_days', 'user_id = ? AND day = ?', kid1, '2026-09-30')).toBe(0);
  });

  it('a zero-point practised day records no goal, so a later-lowered goal counts the points earned after it', () => {
    const { db, kid1 } = setup();
    const now = new Date('2026-09-29T10:00:00Z'); // 12:00 CEST on TODAY
    db.prepare('UPDATE users SET daily_goal = 100 WHERE id = ?').run(kid1);
    const patient = userOf(db, kid1);

    // A round of misses awards nothing and stays below the 100-point goal.
    for (let i = 0; i < 6; i += 1) addCard(db, `Frisch${i}`);
    expect(answerRunWrong(db, patient, startRun(db, patient, { now }), now)).toMatchObject({ awards: [], points: 0 });
    expect(count(db, 'daily_goal_days', 'user_id = ?', kid1)).toBe(0);
    expect(goalWeek(db, patient, now).at(-1)).toEqual({ day: TODAY, xp: 0, reached: false });

    // Lowered to 20, the evening's four due words reach that goal at the target they reach.
    db.prepare('UPDATE users SET daily_goal = 20 WHERE id = ?').run(kid1);
    const relaxed = userOf(db, kid1);
    for (const word of ['Eins', 'Zwei', 'Drei', 'Vier']) addDueCard(db, kid1, word, { dueDay: TODAY });
    const earned = answerRun(db, relaxed, startRun(db, relaxed, { now }), now);
    expect(earned).toMatchObject({ points: 20, practiceDay: TODAY });
    expect(db.prepare('SELECT day, goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ?').all(kid1))
      .toEqual([{ day: TODAY, goal: 20, xp: 20, spelling_only: 1 }]);
    expect(goalWeek(db, relaxed, now).at(-1)).toEqual({ day: TODAY, xp: 20, reached: true });
  });

  it('a Sunday goal reached by answers settled on Monday records Sunday, not the practice day', () => {
    const { db, kid1 } = setup();
    const sundayLate = new Date('2026-09-27T21:50:00Z'); // 23:50 CEST, Sunday 27 September
    const mondayAfterMidnight = new Date('2026-09-27T22:10:00Z'); // 00:10 CEST, Monday 28 September
    for (const word of ['Eins', 'Zwei', 'Drei', 'Vier']) addDueCard(db, kid1, word, { dueDay: '2026-09-27' });
    const run = startRun(db, kid1, { now: sundayLate });
    for (const card of run.cards) {
      submitAttempt(db, kid1, {
        runId: run.id, promptId: roundState(db, kid1, run.id).promptId, answer: card.word, now: sundayLate,
      });
    }
    const result = completeRun(db, kid1, run.id, { now: mondayAfterMidnight });

    expect(result).toMatchObject({ points: 20, practiceDay: '2026-09-28' });
    expect(result.awards.map((award) => award.day)).toEqual(['2026-09-27', '2026-09-27', '2026-09-27', '2026-09-27']);
    // The goal was reached on the answer day, inside the settlement that finished the next day.
    expect(db.prepare('SELECT day, goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ?').all(kid1))
      .toEqual([{ day: '2026-09-27', goal: 20, xp: 20, spelling_only: 1 }]);
    expect(goalWeek(db, userOf(db, kid1), mondayAfterMidnight).slice(-2)).toEqual([
      { day: '2026-09-27', xp: 20, reached: true },
      { day: '2026-09-28', xp: 0, reached: false },
    ]);
  });

  it('judges a late-settled answer day by the target in force for that day, not the target chosen before settlement', () => {
    const { db, kid1 } = setup();
    const sundayLate = new Date('2026-09-27T21:50:00Z'); // 23:50 CEST, Sunday 27 September, target 20
    const mondayAfterMidnight = new Date('2026-09-27T22:10:00Z'); // 00:10 CEST, Monday 28 September
    for (const word of ['Eins', 'Zwei', 'Drei', 'Vier']) addDueCard(db, kid1, word, { dueDay: '2026-09-27' });
    const run = startRun(db, userOf(db, kid1), { now: sundayLate });
    for (const card of run.cards) {
      submitAttempt(db, userOf(db, kid1), {
        runId: run.id, promptId: roundState(db, userOf(db, kid1), run.id).promptId, answer: card.word, now: sundayLate,
      });
    }
    // The parent raises the goal overnight, before the round settles: Sunday's 20 points still reach Sunday's 20.
    db.prepare('UPDATE users SET daily_goal = 100 WHERE id = ?').run(kid1);
    const monday = userOf(db, kid1);
    const result = completeRun(db, monday, run.id, { now: mondayAfterMidnight });

    expect(result).toMatchObject({ points: 20, practiceDay: '2026-09-28' });
    expect(db.prepare('SELECT day, goal, xp, spelling_only, reached_at FROM daily_goal_days WHERE user_id = ?').all(kid1))
      .toEqual([{
        day: '2026-09-27', goal: 20, xp: 20, spelling_only: 1, reached_at: mondayAfterMidnight.toISOString(),
      }]);
    expect(goalWeek(db, monday, mondayAfterMidnight).slice(-2)).toEqual([
      { day: '2026-09-27', xp: 20, reached: true },
      { day: '2026-09-28', xp: 0, reached: false },
    ]);
  });

  it('judges the completion day by the target lowered after its answers, as it always has', () => {
    const { db, kid1 } = setup();
    db.prepare('UPDATE users SET daily_goal = 100 WHERE id = ?').run(kid1);
    for (const word of ['Eins', 'Zwei', 'Drei', 'Vier']) addDueCard(db, kid1, word, { dueDay: TODAY });
    // The answers are given under the 100-point target, then the goal is lowered before the round is finished that day.
    const run = answerWithoutCompleting(db, userOf(db, kid1), startRun(db, userOf(db, kid1), { now: NOW }), NOW);
    db.prepare('UPDATE users SET daily_goal = 20 WHERE id = ?').run(kid1);
    const relaxed = userOf(db, kid1);
    const result = completeRun(db, relaxed, run.id, { now: NOW });

    expect(result).toMatchObject({ points: 20, practiceDay: TODAY });
    expect(db.prepare('SELECT day, goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ?').all(kid1))
      .toEqual([{ day: TODAY, goal: 20, xp: 20, spelling_only: 1 }]);
    expect(goalWeek(db, relaxed, NOW).at(-1)).toEqual({ day: TODAY, xp: 20, reached: true });
  });

  it('a lowered target turns an old unreached row into the day\u2019s first reach, keeping its course qualification', () => {
    const { db, kid1 } = setup();
    db.prepare('UPDATE users SET daily_goal = 100 WHERE id = ?').run(kid1);
    db.prepare(`INSERT INTO lesson_completions (user_id, lesson_id, score, xp, completed_at)
                VALUES (?, 'en-pre-a1-u01-l01', 100, 25, ?)`).run(kid1, '2026-09-29T08:00:00.000Z');
    // A legacy row whose own 100-point target was never reached: 25 points were earned that day.
    db.prepare(`INSERT INTO daily_goal_days (user_id, day, goal, xp, reached_at, spelling_only)
                VALUES (?, ?, 100, 25, ?, 0)`).run(kid1, TODAY, NOW.toISOString());
    db.prepare('UPDATE users SET daily_goal = 20 WHERE id = ?').run(kid1);
    const relaxed = userOf(db, kid1);

    // A round of misses keeps the day at the course's 25 points.
    for (let i = 0; i < 6; i += 1) addCard(db, `Frisch${i}`);
    expect(answerRunWrong(db, relaxed, startRun(db, relaxed, { now: NOW }), NOW)).toMatchObject({ awards: [], points: 0 });

    expect(db.prepare('SELECT day, goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ?').all(kid1))
      .toEqual([{ day: TODAY, goal: 20, xp: 25, spelling_only: 0 }]);
    expect(goalWeek(db, relaxed, NOW).at(-1)).toEqual({ day: TODAY, xp: 25, reached: true });
  });

  it('a goal row left under an unreached higher target records the target the day actually reaches', () => {
    const { db, kid1 } = setup();
    // A practice-only row written under the old 100-point goal, at zero points: the day never reached it.
    db.prepare(`INSERT INTO daily_goal_days (user_id, day, goal, xp, reached_at, spelling_only)
                VALUES (?, ?, 100, 0, ?, 1)`).run(kid1, TODAY, NOW.toISOString());
    db.prepare('UPDATE users SET daily_goal = 20 WHERE id = ?').run(kid1);
    const relaxed = userOf(db, kid1);
    for (const word of ['Eins', 'Zwei', 'Drei', 'Vier']) addDueCard(db, kid1, word, { dueDay: TODAY });
    answerRun(db, relaxed, startRun(db, relaxed, { now: NOW }), NOW);

    expect(db.prepare('SELECT goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ?').get(kid1))
      .toEqual({ goal: 20, xp: 20, spelling_only: 1 });
    expect(goalWeek(db, relaxed, NOW).at(-1)).toEqual({ day: TODAY, xp: 20, reached: true });
  });

  it('a 23:50 answer is awarded on that Amsterdam day', () => {
    const { db, kid1 } = setup();
    const late = new Date('2026-07-15T21:50:00Z'); // 23:50 CEST
    const cardId = addDueCard(db, kid1, 'Nacht', { dueDay: '2026-07-15' });
    const run = startRun(db, kid1, { now: late });
    submitPrompt(db, kid1, run.id, 'Nacht', late);
    const result = completeRun(db, kid1, run.id, { now: late });
    expect(result.awards).toEqual([{ attemptId: expect.any(Number), cardId, day: '2026-07-15', points: 5 }]);
    // Five points stay below the default goal: the day is practised, not reached.
    expect(count(db, 'daily_goal_days', 'user_id = ?', kid1)).toBe(0);
  });

  it('keeps the award on the Amsterdam day across both DST changes', () => {
    for (const [word, now, day] of [
      ['Fruehling', new Date('2026-03-29T00:30:00Z'), '2026-03-29'], // 01:30 CET, just after the spring change
      ['Herbst', new Date('2026-10-25T00:30:00Z'), '2026-10-25'], // 02:30 CEST, just after the autumn change
    ]) {
      const { db, kid1 } = setup();
      const cardId = addDueCard(db, kid1, word, { dueDay: day });
      const run = startRun(db, kid1, { now });
      submitPrompt(db, kid1, run.id, word, now);
      expect(completeRun(db, kid1, run.id, { now }).awards).toEqual([{ attemptId: expect.any(Number), cardId, day, points: 5 }]);
    }
  });

  it('a Sunday 23:50 answer completed after midnight spends Sunday, not Monday', () => {
    const { db, kid1 } = setup();
    const sundayLate = new Date('2026-09-27T21:50:00Z'); // 23:50 CEST, Sunday 27 September
    const mondayAfterMidnight = new Date('2026-09-27T22:10:00Z'); // 00:10 CEST, Monday 28 September
    const cardId = addDueCard(db, kid1, 'Sonntag', { dueDay: '2026-09-27' });
    const run = startRun(db, kid1, { now: sundayLate });
    submitAttempt(db, kid1, {
      runId: run.id, promptId: roundState(db, kid1, run.id).promptId, answer: 'Sonntag', now: sundayLate,
    });
    const result = completeRun(db, kid1, run.id, { now: mondayAfterMidnight });

    // the answer's own day is awarded, while finishing still marks the completion day as practised
    expect(result).toMatchObject({ points: 5, practiceDay: '2026-09-28' });
    expect(result.awards).toEqual([{ attemptId: expect.any(Number), cardId, day: '2026-09-27', points: 5 }]);
    // the points sit on Sunday's allowance; only the completion day is a practice day
    expect(spellingXpOnDay(db, kid1, '2026-09-27')).toBe(5);
    expect(spellingXpOnDay(db, kid1, '2026-09-28')).toBe(0);
    // five points on Sunday and none on Monday: the day is practised, not reached, so no goal row claims it
    expect(count(db, 'daily_goal_days', 'user_id = ?', kid1)).toBe(0);

    // Sunday's board week holds the points; the completion day's week shows the practice day but no points
    const sundayBoard = familyBoard(db, { viewerId: kid1, now: new Date('2026-09-27T21:55:00Z'), view: 'spelling' });
    expect(sundayBoard.members).toEqual([expect.objectContaining({ xp: 5, daysPractised: 0 })]);
    const mondayBoard = familyBoard(db, { viewerId: kid1, now: new Date('2026-09-28T10:00:00Z'), view: 'spelling' });
    expect(mondayBoard.members).toEqual([expect.objectContaining({ xp: 0, daysPractised: 1 })]);
    expect(mondayBoard.members[0].days).toEqual([true, false, false, false, false, false, false]);
  });

  it('the answer-day rule holds in winter time too (CET)', () => {
    const { db, kid1 } = setup();
    const sundayLate = new Date('2026-12-06T22:50:00Z'); // 23:50 CET, Sunday 6 December
    const mondayAfterMidnight = new Date('2026-12-06T23:10:00Z'); // 00:10 CET, Monday 7 December
    const cardId = addDueCard(db, kid1, 'Winter', { dueDay: '2026-12-06' });
    const run = startRun(db, kid1, { now: sundayLate });
    submitAttempt(db, kid1, {
      runId: run.id, promptId: roundState(db, kid1, run.id).promptId, answer: 'Winter', now: sundayLate,
    });
    const result = completeRun(db, kid1, run.id, { now: mondayAfterMidnight });
    expect(result).toMatchObject({ points: 5, practiceDay: '2026-12-07' });
    expect(result.awards).toEqual([{ attemptId: expect.any(Number), cardId, day: '2026-12-06', points: 5 }]);
    expect(spellingXpOnDay(db, kid1, '2026-12-06')).toBe(5);
    expect(spellingXpOnDay(db, kid1, '2026-12-07')).toBe(0);
    expect(count(db, 'daily_goal_days', 'user_id = ?', kid1)).toBe(0); // five points do not reach the goal
    expect(familyBoard(db, { viewerId: kid1, now: new Date('2026-12-06T22:55:00Z'), view: 'spelling' }).members)
      .toEqual([expect.objectContaining({ xp: 5 })]);
  });

  it('splits the allowance of a round whose answers span two Amsterdam days', () => {
    const { db, kid1 } = setup();
    const sundayLate = new Date('2026-09-27T21:50:00Z'); // 23:50 CEST
    const monday = new Date('2026-09-28T08:00:00Z'); // 10:00 CEST
    const words = ['Eins', 'Zwei', 'Drei', 'Vier', 'Fuenf', 'Sechs'];
    for (const word of words) addDueCard(db, kid1, word, { dueDay: '2026-09-27' });
    const run = startRun(db, kid1, { now: sundayLate });

    // the first three answers belong to Sunday, the rest to Monday; the round finishes on Monday
    const answered = [];
    for (const [index, cardId] of run.cardIds.entries()) {
      const at = index < 3 ? sundayLate : monday;
      const word = run.cards.find((card) => card.cardId === cardId).word;
      const state = roundState(db, kid1, run.id);
      submitAttempt(db, kid1, { runId: run.id, promptId: state.promptId, answer: word, now: at });
      answered.push({ cardId, day: index < 3 ? '2026-09-27' : '2026-09-28' });
    }
    const result = completeRun(db, kid1, run.id, { now: monday });
    expect(result.awards).toHaveLength(6);
    expect(result.awards.map((award) => [award.cardId, award.day])).toEqual(answered.map((a) => [a.cardId, a.day]));
    expect(result.points).toBe(30);
    expect(db.prepare('SELECT awarded_day, COUNT(*) FROM spelling_attempts WHERE user_id = ? GROUP BY awarded_day ORDER BY awarded_day')
      .all(kid1)).toEqual([{ awarded_day: '2026-09-27', 'COUNT(*)': 3 }, { awarded_day: '2026-09-28', 'COUNT(*)': 3 }]);
    expect(result.practiceDay).toBe('2026-09-28');
  });

  it('a spelling-only day never earns the course goal-week badge, while a real course day still does', () => {
    const { db, kid1 } = setup();
    const insertDay = db.prepare("INSERT INTO daily_goal_days (user_id, day, goal, xp, reached_at) VALUES (?, ?, 20, 30, 'x')");
    for (const day of ['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05', '2026-09-06']) insertDay.run(kid1, day);

    // Spelling alone reaches the 20-point goal on 7 September: a spelling-only goal day, never a course badge day.
    for (const word of ['Badge', 'Eins', 'Zwei', 'Drei']) addDueCard(db, kid1, word, { dueDay: '2026-09-07' });
    const day = new Date('2026-09-07T10:00:00Z');
    answerRun(db, kid1, startRun(db, kid1, { now: day }), day);
    expect(db.prepare('SELECT goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ? AND day = ?').get(kid1, '2026-09-07'))
      .toEqual({ goal: 20, xp: 20, spelling_only: 1 });
    expect(awardBadges(db, content, kid1, { now: day })).toEqual([]);

    db.prepare(`INSERT INTO lesson_completions (user_id, lesson_id, score, xp, completed_at)
                VALUES (?, 'en-pre-a1-u01-l01', 80, 30, '2026-09-07T10:05:00.000Z')`).run(kid1);
    recordDailyGoal(db, userOf(db, kid1), new Date('2026-09-07T10:05:00Z'));
    expect(db.prepare('SELECT spelling_only FROM daily_goal_days WHERE user_id = ? AND day = ?').pluck().get(kid1, '2026-09-07')).toBe(0);
    expect(awardBadges(db, content, kid1, { now: new Date('2026-09-07T10:05:00Z') })).toEqual(['goal-week']);
  });

  it('a day with course XP below its goal becomes a course goal day when spelling tops it up', () => {
    // Both orders: the lesson first, then the spelling round, and the other way round.
    for (const order of ['lesson first', 'spelling first']) {
      const { db, kid1 } = setup();
      db.prepare('UPDATE users SET daily_goal = 50 WHERE id = ?').run(kid1);
      // Six course days before it, so the fixed day is the seventh the goal-week badge counts.
      const insertDay = db.prepare("INSERT INTO daily_goal_days (user_id, day, goal, xp, reached_at) VALUES (?, ?, 20, 30, 'x')");
      for (const day of ['2026-09-23', '2026-09-24', '2026-09-25', '2026-09-26', '2026-09-27', '2026-09-28']) insertDay.run(kid1, day);
      // 30 course points on TODAY stay below the 50-point goal until four awarded words add their 20.
      const lessonAt = (iso) => db.prepare(`INSERT INTO lesson_completions (user_id, lesson_id, score, xp, completed_at)
                                            VALUES (?, 'en-pre-a1-u01-l01', 80, 30, ?)`).run(kid1, iso);
      const round = () => {
        for (const word of ['Eins', 'Zwei', 'Drei', 'Vier']) addDueCard(db, kid1, word, { dueDay: TODAY });
        return answerRun(db, userOf(db, kid1), startRun(db, userOf(db, kid1), { now: NOW }), NOW);
      };

      if (order === 'lesson first') {
        lessonAt('2026-09-29T09:00:00.000Z');
        expect(round()).toMatchObject({ points: 20 });
      } else {
        // Spelling alone stays below the 50-point goal and records no day; the lesson then tops the day up.
        expect(round()).toMatchObject({ points: 20 });
        expect(count(db, 'daily_goal_days', 'user_id = ? AND day = ?', kid1, TODAY)).toBe(0);
        lessonAt('2026-09-29T11:00:00.000Z');
        expect(recordDailyGoal(db, userOf(db, kid1), NOW)).toMatchObject({ goal: 50, xp: 50, reached: true, reachedNow: true });
      }

      // The learner did course work that day, so the day is no spelling-only day, whichever came first.
      expect(db.prepare('SELECT day, goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ? AND day = ?').get(kid1, TODAY))
        .toEqual({ day: TODAY, goal: 50, xp: 50, spelling_only: 0 });
      expect(goalWeek(db, userOf(db, kid1), NOW).at(-1)).toEqual({ day: TODAY, xp: 50, reached: true });
      expect(awardBadges(db, content, kid1, { now: NOW })).toEqual(['goal-week']);
    }
  });

  it('a day reached by spelling points alone keeps its spelling-only flag', () => {
    const { db, kid1 } = setup();
    // The default 20-point goal is reached by four awarded words and no course work at all.
    for (const word of ['Eins', 'Zwei', 'Drei', 'Vier']) addDueCard(db, kid1, word, { dueDay: TODAY });
    expect(answerRun(db, userOf(db, kid1), startRun(db, userOf(db, kid1), { now: NOW }), NOW)).toMatchObject({ points: 20 });

    expect(db.prepare('SELECT day, goal, xp, spelling_only FROM daily_goal_days WHERE user_id = ?').all(kid1))
      .toEqual([{ day: TODAY, goal: 20, xp: 20, spelling_only: 1 }]);
  });

  it('the database itself refuses an eleventh award in one day', () => {
    const { db, kid1 } = setup();
    const secondRun = db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, started_at, finished_at, outcome, prompt_secret)
                                  VALUES (?, 'bank', '[]', 'x', 'x', 'completed', ?)`).run(kid1, 'd'.repeat(64)).lastInsertRowid;
    const insertAttempt = db.prepare(`INSERT INTO spelling_attempts
      (run_id, user_id, card_id, first_attempt, submitted_text, correct, submitted_at, eligible, awarded_day, award_rank)
      VALUES (?, ?, ?, 1, 'Schutz', 1, 'x', 1, ?, ?)`);
    const otherCard = addCard(db, 'Andere');
    expect(() => insertAttempt.run(secondRun, kid1, otherCard, TODAY, 11)).toThrow(/CHECK|UNIQUE/);
  });
});
