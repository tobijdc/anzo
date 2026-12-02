// Spelling runs on the database: selecting and pinning a round, resuming it, submitting attempts and
// finishing it. Selection and replay are pure in queue.js; the schedule is in progress.js.
import { createHash } from 'node:crypto';
import { amsterdamDate } from '../lib/gamification.js';
import { recordSpellingDay } from '../lib/activity.js';
import { gradeSpelling } from './grading.js';
import { selectRound, roundQueue } from './queue.js';
import { applyFirstAttempt } from './progress.js';
import { completionResult, settleRunAwards } from './scoring.js';

export class SpellingError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const userIdOf = (user) => Number(user?.id ?? user);
const userOf = (user) => (typeof user === 'object' && user !== null ? user : { id: userIdOf(user) });

/** The bank revision a run is pinned to: a digest of the live card rows (archived revisions are history). */
export function currentBankRevision(db) {
  const rows = db.prepare(`SELECT card_id, locale, word, COALESCE(example_sentence, '') AS example_sentence, category
                           FROM spelling_cards WHERE archived = 0 ORDER BY card_id`).all();
  const hash = createHash('sha1');
  for (const row of rows) {
    hash.update(`${row.card_id}\u0000${row.locale}\u0000${row.word}\u0000${row.example_sentence}\u0000${row.category}\n`);
  }
  return `sha1:${hash.digest('hex')}`;
}

/** The round's candidate pools: due reviews (oldest due day first) and never-seen cards, both live only. */
export function candidatesFor(db, userId, now) {
  const today = amsterdamDate(now);
  const due = db.prepare(`SELECT c.card_id AS cardId, p.due_day AS dueDay
                          FROM spelling_progress p
                          JOIN spelling_cards c ON c.card_id = p.card_id AND c.archived = 0
                          WHERE p.user_id = ? AND p.due_day <= ?
                          ORDER BY p.due_day, c.card_id`).all(userId, today);
  const fresh = db.prepare(`SELECT c.card_id AS cardId
                            FROM spelling_cards c
                            LEFT JOIN spelling_progress p ON p.card_id = c.card_id AND p.user_id = ?
                            WHERE c.archived = 0 AND p.card_id IS NULL
                            ORDER BY c.card_id`).all(userId);
  return { due, fresh };
}

function runFromRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    bankRevision: row.bank_revision,
    cardIds: row.card_ids ? JSON.parse(row.card_ids) : [],
    pinnedCards: row.pinned_cards ? JSON.parse(row.pinned_cards) : null,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    outcome: row.outcome,
  };
}

function cardsFor(db, cardIds, pinnedCards = null) {
  const statement = db.prepare(`SELECT id, card_id, locale, word, example_sentence, category, archived
                                FROM spelling_cards WHERE card_id = ?
                                ORDER BY archived, id DESC LIMIT 1`);
  return cardIds.map((cardId) => {
    const row = statement.get(cardId);
    if (!row) return undefined;
    if (pinnedCards !== null) {
      if (!Object.hasOwn(pinnedCards, cardId)) return undefined;
      return { rowId: row.id, ...pinnedCards[cardId], archived: row.archived === 1 };
    }
    return {
      rowId: row.id,
      cardId: row.card_id,
      locale: row.locale,
      word: row.word,
      exampleSentence: row.example_sentence,
      category: row.category,
      archived: row.archived === 1,
    };
  });
}

/** The learner's latest unfinished run, or null. */
export function openRun(db, user) {
  const row = db.prepare(`SELECT * FROM spelling_runs
                          WHERE user_id = ? AND finished_at IS NULL
                          ORDER BY id DESC LIMIT 1`).get(userIdOf(user));
  return row ? runFromRow(row) : null;
}

/** A run's stored attempts, oldest first. The first attempt of a card in the run is the one that moved its schedule. */
export function runAttempts(db, run) {
  return db.prepare('SELECT * FROM spelling_attempts WHERE run_id = ? AND user_id = ? ORDER BY id').all(run.id, run.userId);
}

/** A run owned by this user, or SpellingError run_not_found. Another user's run is indistinguishable from a missing one. */
export function getRun(db, user, runId) {
  const row = db.prepare('SELECT * FROM spelling_runs WHERE id = ? AND user_id = ?').get(Number(runId), userIdOf(user));
  if (!row) throw new SpellingError('run_not_found', 404);
  return runFromRow(row);
}

/**
 * Start a spelling round. The learner's open run is resumed; otherwise a new run is pinned to the
 * current bank revision and its selected cards. With no available cards, SpellingError no_cards is raised.
 */
export function startRun(db, user, { now = new Date() } = {}) {
  const userId = userIdOf(user);
  return db.transaction(() => {
    const open = openRun(db, userOf(user));
    if (open) return { ...open, cards: cardsFor(db, open.cardIds, open.pinnedCards) };

    const revision = currentBankRevision(db);
    const selected = selectRound(candidatesFor(db, userId, now)).cards;
    if (selected.length === 0) throw new SpellingError('no_cards', 409);
    const cardIds = selected.map((card) => card.cardId);
    const cards = cardsFor(db, cardIds);
    if (cards.some((card) => !card)) throw new SpellingError('card_not_found', 409);
    const pinnedCards = Object.fromEntries(cards.map(({ cardId, locale, word, exampleSentence, category }) =>
      [cardId, { cardId, locale, word, exampleSentence, category }]));
    const startedAt = now.toISOString();
    const info = db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, pinned_cards, started_at)
                             VALUES (?, ?, ?, ?, ?)`).run(
      userId, revision, JSON.stringify(cardIds), JSON.stringify(pinnedCards), startedAt,
    );
    const run = getRun(db, userOf(user), info.lastInsertRowid);
    return { ...run, cards: cardsFor(db, run.cardIds, run.pinnedCards) };
  }).immediate();
}

/** The stored attempts and the cards still to come, in presentation order. */
export function roundState(db, user, runId) {
  const run = getRun(db, user, runId);
  const attempts = runAttempts(db, run);
  const queue = roundQueue(run.cardIds, attempts);
  return { run, queue, current: queue[0] ?? null, cards: cardsFor(db, run.cardIds, run.pinnedCards) };
}

function attemptResult(db, run, attempt, replayed) {
  const attempts = runAttempts(db, run);
  return {
    attemptId: attempt.id,
    runId: run.id,
    cardId: attempt.card_id,
    firstAttempt: attempt.first_attempt === 1,
    correct: attempt.correct === 1,
    answer: attempt.submitted_text,
    submittedAt: attempt.submitted_at,
    replayed,
    strength: attempt.schedule_strength ?? null,
    dueDay: attempt.schedule_due_day ?? null,
    eligible: attempt.eligible === 1,
    awardedDay: attempt.awarded_day ?? null,
    queue: roundQueue(run.cardIds, attempts),
  };
}

function expectedWord(db, run, cardId) {
  if (run.pinnedCards !== null) {
    const exists = db.prepare('SELECT 1 FROM spelling_cards WHERE card_id = ? LIMIT 1').get(cardId);
    const card = run.pinnedCards[cardId];
    if (!exists || !card) throw new SpellingError('card_not_found', 409);
    return card.word;
  }
  const word = db.prepare(`SELECT word FROM spelling_cards WHERE card_id = ?
                           ORDER BY archived, id DESC LIMIT 1`).pluck().get(cardId);
  if (word === undefined) throw new SpellingError('card_not_found', 409);
  return word;
}

function submitInRun(db, run, { cardId, answer, now }) {
  const attempts = db.prepare(`SELECT * FROM spelling_attempts
                               WHERE run_id = ? AND user_id = ? AND card_id = ? ORDER BY id`)
    .all(run.id, run.userId, cardId);
  const first = attempts.find((attempt) => attempt.first_attempt === 1);
  const retry = attempts.find((attempt) => attempt.first_attempt === 0);

  if (retry) return attemptResult(db, run, retry, true);
  if (first) {
    if (first.correct === 1) return attemptResult(db, run, first, true);

    const word = expectedWord(db, run, cardId);
    const graded = gradeSpelling(answer, word);
    // The same wrong text as the first attempt is a replay, not a second answer: harmless, and no retry is consumed.
    if (graded.answer === first.submitted_text) return attemptResult(db, run, first, true);

    if (roundQueue(run.cardIds, runAttempts(db, run))[0] !== cardId) throw new SpellingError('card_not_next', 409);
    const info = db.prepare(`INSERT INTO spelling_attempts
                             (run_id, user_id, card_id, first_attempt, submitted_text, correct, submitted_at,
                              schedule_strength, schedule_due_day)
                             VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`)
      .run(run.id, run.userId, cardId, graded.answer, graded.correct ? 1 : 0, now.toISOString(),
        first.schedule_strength, first.schedule_due_day);
    const stored = db.prepare('SELECT * FROM spelling_attempts WHERE id = ?').get(info.lastInsertRowid);
    return attemptResult(db, run, stored, false);
  }

  if (roundQueue(run.cardIds, runAttempts(db, run))[0] !== cardId) throw new SpellingError('card_not_next', 409);

  const graded = gradeSpelling(answer, expectedWord(db, run, cardId));
  let info;
  try {
    info = db.prepare(`INSERT INTO spelling_attempts
                       (run_id, user_id, card_id, first_attempt, submitted_text, correct, submitted_at)
                       VALUES (?, ?, ?, 1, ?, ?, ?)`)
      .run(run.id, run.userId, cardId, graded.answer, graded.correct ? 1 : 0, now.toISOString());
  } catch (error) {
    // The partial unique index owns the one-first-attempt-per-run-and-card rule: a racing replay reads that row.
    if (!/UNIQUE/.test(error.message)) throw error;
    const stored = db.prepare(`SELECT * FROM spelling_attempts
                               WHERE run_id = ? AND user_id = ? AND card_id = ? AND first_attempt = 1`).get(run.id, run.userId, cardId);
    return attemptResult(db, run, stored, true);
  }
  const schedule = applyFirstAttempt(db, { userId: run.userId, cardId, correct: graded.correct, now });
  db.prepare('UPDATE spelling_attempts SET schedule_strength = ?, schedule_due_day = ?, eligible = ? WHERE id = ?')
    .run(schedule.strength, schedule.dueDay, schedule.eligible ? 1 : 0, info.lastInsertRowid);
  const stored = db.prepare('SELECT * FROM spelling_attempts WHERE id = ?').get(info.lastInsertRowid);
  return attemptResult(db, run, stored, false);
}

/**
 * Submit an answer. The first attempt in the run decides the schedule; a later attempt is the one
 * unscored retry. A replay of a stored answer returns the stored result and writes nothing.
 */
export function submitAttempt(db, user, { runId, cardId, answer, now = new Date() } = {}) {
  return db.transaction(() => {
    const run = getRun(db, user, runId);
    const id = String(cardId ?? '');
    if (!run.cardIds.includes(id)) throw new SpellingError('card_not_in_run', 400);
    if (run.finishedAt) {
      const submitted = gradeSpelling(answer, '').answer;
      const stored = runAttempts(db, run).find((attempt) => attempt.card_id === id && attempt.submitted_text === submitted);
      if (stored) return attemptResult(db, run, stored, true);
      throw new SpellingError('run_finished', 409);
    }
    return submitInRun(db, run, { cardId: id, answer, now });
  })();
}

/**
 * Finish a run as 'completed' or 'ended_early'. The first finishing call wins; repeats return that
 * same stored result without writing, and an ended or completed run never changes outcome afterwards.
 * A completed run settles its spelling awards and records its spelling practice day in the same transaction.
 */
export function finishRun(db, user, runId, outcome, { now = new Date() } = {}) {
  if (!['completed', 'ended_early'].includes(outcome)) throw new SpellingError('invalid_outcome', 400);
  return db.transaction(() => {
    const run = getRun(db, user, runId);
    if (run.finishedAt) return completionResult(db, run);
    const info = db.prepare(`UPDATE spelling_runs SET finished_at = ?, outcome = ?
                             WHERE id = ? AND user_id = ? AND finished_at IS NULL`)
      .run(now.toISOString(), outcome, run.id, run.userId);
    if (info.changes === 0) return completionResult(db, getRun(db, user, runId));
    if (outcome === 'completed') {
      settleRunAwards(db, run, { now });
      recordSpellingDay(db, userOf(user), now);
    }
    return completionResult(db, getRun(db, user, runId));
  })();
}

export const completeRun = (db, user, runId, options) => finishRun(db, user, runId, 'completed', options);
export const endRunEarly = (db, user, runId, options) => finishRun(db, user, runId, 'ended_early', options);
