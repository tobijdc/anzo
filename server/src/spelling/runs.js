// Spelling runs on the database: selecting and pinning a round, resuming it, submitting attempts and
// finishing it. Selection and replay are pure in queue.js; the schedule is in progress.js.
import { createHmac, randomBytes } from 'node:crypto';
import { amsterdamDate, effectiveDailyGoal } from '../lib/gamification.js';
import { recordSpellingAwardDays, recordSpellingDay } from '../lib/activity.js';
import { gradeSpelling } from './grading.js';
import { selectRound, roundQueue } from './queue.js';
import { applyFirstAttempt } from './progress.js';
import { completionResult, settleRunAwards } from './scoring.js';
import { bankRevision, readBankRevision } from './revision.js';
import { practiceCategoriesOf, readSpellingCatalog } from './packs.js';
import { spellingPracticePackIdsOf } from '../lib/users.js';

export class SpellingError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const userIdOf = (user) => Number(user?.id ?? user);
const userOf = (user) => (typeof user === 'object' && user !== null ? user : { id: userIdOf(user) });

/**
 * The bank revision a new run is pinned to: the pointer the importer committed, so a round pins exactly the store the
 * import installed. Before the first import (a pre-upgrade database) there is no pointer; the card-only digest keeps such
 * a round on the legacy root-manifest fallback, as it was served before.
 */
export function currentBankRevision(db) {
  const committed = readBankRevision(db);
  if (committed) return committed;
  const rows = db.prepare(`SELECT card_id, locale, word, COALESCE(example_sentence, '') AS example_sentence, category
                           FROM spelling_cards WHERE archived = 0 ORDER BY card_id`).all();
  return bankRevision(rows);
}

/**
 * The account's spelling scope, as filter values: the selected categories, the focus card ids and the expanded labels of
 * the own package choice, each null when that dimension is unrestricted. Server-owned values read by user id, never
 * request filters, so no client can widen a selection; an empty array is a selection of nothing and allows no card, and
 * an unknown/empty package resolution binds `'[]'`, never null. `type = 'text'` matters for a hand-edited row:
 * `json_each` renders a stored object or array element as its JSON text, which must not match a card's own label.
 */
const SCOPE_SQL = `
  AND (@categories IS NULL OR c.category COLLATE BINARY IN
    (SELECT value FROM json_each(@categories) WHERE type = 'text'))
  AND (@focusCardIds IS NULL OR c.card_id IN
    (SELECT value FROM json_each(@focusCardIds) WHERE type = 'text'))
  AND (@practiceCategories IS NULL OR c.category COLLATE BINARY IN
    (SELECT value FROM json_each(@practiceCategories) WHERE type = 'text'))`;

function storedScope(db, userId) {
  return db.prepare(`SELECT spelling_categories, spelling_focus_card_ids, spelling_practice_pack_ids
                     FROM users WHERE id = ?`).get(userId);
}

/**
 * Resolve the stored account filters into SQL bindings. `practiceCategories` is either null (no own selection) or a JSON
 * text array of exact labels; an unknown key, an empty list or a hand-edited non-string yields '[]' (matches nothing)
 * and never null (which would widen to the whole bank). A defective catalog only matters when an own selection exists.
 */
function resolveScope(row, { catalog, catalogError, ignorePractice = false } = {}) {
  const practiceKeys = spellingPracticePackIdsOf(row);
  const hasPractice = practiceKeys !== null;
  let practiceCategories = null;
  if (hasPractice && !ignorePractice) {
    if (catalogError) throw catalogError;
    const active = catalog ?? readSpellingCatalog();
    practiceCategories = practiceCategoriesOf(active, practiceKeys);
  }
  return {
    categories: row.spelling_categories,
    focusCardIds: row.spelling_focus_card_ids,
    practiceCategories,
    practiceKeys,
    hasPractice,
  };
}

function bindingsOf(scope, includePractice = true) {
  return {
    categories: scope.categories,
    focusCardIds: scope.focusCardIds,
    practiceCategories: includePractice ? scope.practiceCategories : null,
  };
}

/** The round's candidate pools: due reviews (oldest due day first) and never-seen cards, both live and in scope. */
export function candidatesFor(db, userId, now, { catalog, catalogError } = {}) {
  const row = storedScope(db, userId);
  const scope = row ? resolveScope(row, { catalog, catalogError }) : null;
  if (!scope) return { due: [], fresh: [] };
  const bindings = bindingsOf(scope);
  const today = amsterdamDate(now);
  const due = db.prepare(`SELECT c.card_id AS cardId, p.due_day AS dueDay
                          FROM spelling_progress p
                          JOIN spelling_cards c ON c.card_id = p.card_id AND c.archived = 0
                          WHERE p.user_id = @userId AND p.due_day <= @today
                          ${SCOPE_SQL}
                          ORDER BY p.due_day, c.card_id`).all({ ...bindings, userId, today });
  const fresh = db.prepare(`SELECT c.card_id AS cardId
                            FROM spelling_cards c
                            LEFT JOIN spelling_progress p ON p.card_id = c.card_id AND p.user_id = @userId
                            WHERE c.archived = 0 AND p.card_id IS NULL
                            ${SCOPE_SQL}
                            ORDER BY c.card_id`).all({ ...bindings, userId });
  return { due, fresh };
}

/**
 * What the account's selection matches in the live bank, for the summary: { words, categoryCount, focusCount }. null
 * means the learner has no configured restriction. The two counts are the stored list lengths, so a stale category or an
 * archived focus word still counts while it stays selected; `words` counts the live cards that pass the filters. With
 * includePractice true (the default) the own package choice is included (the effective count); with false the count is
 * the admin-only one used for the summary's `scope` (before the own choice).
 */
export function scopedBankCounts(db, userId, { catalog, catalogError, includePractice = true } = {}) {
  const row = storedScope(db, userId);
  if (!row) return null;
  const scope = resolveScope(row, { catalog, catalogError, ignorePractice: !includePractice });
  const restricted = scope.categories !== null || scope.focusCardIds !== null || (includePractice && scope.hasPractice);
  if (!restricted) return null;
  const bindings = bindingsOf(scope, includePractice);
  return db.prepare(`SELECT COUNT(*) AS words,
                            json_array_length(@categories) AS categoryCount,
                            json_array_length(@focusCardIds) AS focusCount
                     FROM spelling_cards c
                     WHERE c.archived = 0 ${SCOPE_SQL}`).get(bindings);
}

/**
 * The live cards in the admin scope (categories and focus, before the own package selection), grouped by category, each
 * with its live count and how many have a progress row for this account. One grouped query; the caller adds the
 * disjoint package labels server-side. `practised` means at least one stored answer (a wrong first attempt counts too).
 */
export function spellingCategoryStats(db, userId) {
  const row = storedScope(db, userId);
  if (!row) return [];
  const bindings = {
    categories: row.spelling_categories,
    focusCardIds: row.spelling_focus_card_ids,
    practiceCategories: null,
  };
  return db.prepare(`SELECT c.category AS category,
                            COUNT(*) AS words,
                            COUNT(p.card_id) AS practised
                     FROM spelling_cards c
                     LEFT JOIN spelling_progress p ON p.card_id = c.card_id AND p.user_id = @userId
                     WHERE c.archived = 0
                     ${SCOPE_SQL}
                     GROUP BY c.category`).all({ ...bindings, userId });
}

/** The effective live word count of one account, or the whole live bank when no filter is configured. */
export function effectiveWordCount(db, userId, { catalog, catalogError } = {}) {
  const counts = scopedBankCounts(db, userId, { catalog, catalogError });
  if (counts) return counts.words;
  return db.prepare('SELECT COUNT(*) FROM spelling_cards WHERE archived = 0').pluck().get();
}

function runFromRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    bankRevision: row.bank_revision,
    promptSecret: row.prompt_secret,
    cardIds: row.card_ids ? JSON.parse(row.card_ids) : [],
    pinnedCards: row.pinned_cards ? JSON.parse(row.pinned_cards) : null,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    outcome: row.outcome,
  };
}

/**
 * The cards of a run, in presentation order. A pinned run answers from its pin: `clue` is the text the round was started
 * with, `null` when it pinned none — and just as deliberately not the live row's text, so a card imported afterwards does
 * not change a running round. Only `startRun`'s own read of the live bank asks for the live text (`forPin`); a legacy run
 * without pins keeps answering `null`, because no pin ever recorded a text for it.
 */
function cardsFor(db, cardIds, pinnedCards = null, { forPin = false } = {}) {
  const statement = db.prepare(`SELECT id, card_id, locale, word, example_sentence, category, clue, archived
                                FROM spelling_cards WHERE card_id = ?
                                ORDER BY archived, id DESC LIMIT 1`);
  return cardIds.map((cardId) => {
    const row = statement.get(cardId);
    if (!row) return undefined;
    if (pinnedCards !== null) {
      if (!Object.hasOwn(pinnedCards, cardId)) return undefined;
      return { rowId: row.id, ...pinnedCards[cardId], clue: pinnedCards[cardId].clue ?? null, archived: row.archived === 1 };
    }
    return {
      rowId: row.id,
      cardId: row.card_id,
      locale: row.locale,
      word: row.word,
      exampleSentence: row.example_sentence,
      category: row.category,
      clue: forPin ? row.clue ?? null : null,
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
export function startRun(db, user, { now = new Date(), catalog, catalogError } = {}) {
  const userId = userIdOf(user);
  return db.transaction(() => {
    const open = openRun(db, userOf(user));
    if (open) return { ...open, cards: cardsFor(db, open.cardIds, open.pinnedCards) };

    const revision = currentBankRevision(db);
    const selected = selectRound(candidatesFor(db, userId, now, { catalog, catalogError })).cards;
    if (selected.length === 0) throw new SpellingError('no_cards', 409);
    const cardIds = selected.map((card) => card.cardId);
    // the live bank is read with the clue: a new round pins the text the bank carries now, together with its card text
    const cards = cardsFor(db, cardIds, null, { forPin: true });
    if (cards.some((card) => !card)) throw new SpellingError('card_not_found', 409);
    const pinnedCards = Object.fromEntries(cards.map(({ cardId, locale, word, exampleSentence, category, clue }) =>
      [cardId, { cardId, locale, word, exampleSentence, category, clue }]));
    const startedAt = now.toISOString();
    const info = db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, pinned_cards, started_at,
                                                      prompt_secret)
                             VALUES (?, ?, ?, ?, ?, ?)`).run(
      userId, revision, JSON.stringify(cardIds), JSON.stringify(pinnedCards), startedAt, randomBytes(32).toString('hex'),
    );
    const run = getRun(db, userOf(user), info.lastInsertRowid);
    return { ...run, cards: cardsFor(db, run.cardIds, run.pinnedCards) };
  }).immediate();
}

/**
 * The id of one occurrence of a card in a run: an HMAC keyed by the run's private secret, so it names neither the card
 * nor how often it came back and cannot be recomputed from a candidate word. A run without a secret is a schema error:
 * 029 backfills every existing row, and falling back to an unkeyed digest would restore the leak.
 */
export function promptIdOf(run, cardId, occurrence) {
  if (!run?.promptSecret) throw new Error('spelling run has no prompt secret');
  return createHmac('sha256', Buffer.from(run.promptSecret, 'hex'))
    .update(`${run.id}\u0000${cardId}\u0000${occurrence}`).digest('hex').slice(0, 16);
}

/** One read of a run's state: its stored attempts, the queue, the pending prompt and the pinned card texts. */
function stateOf(db, run) {
  const attempts = runAttempts(db, run);
  const queue = roundQueue(run.cardIds, attempts);
  const current = queue[0] ?? null;
  const occurrence = current === null ? null : attempts.filter((attempt) => attempt.card_id === current).length + 1;
  return {
    run,
    attempts,
    queue,
    current,
    promptId: occurrence === null ? null : promptIdOf(run, current, occurrence),
    cards: cardsFor(db, run.cardIds, run.pinnedCards),
  };
}

/** The stored attempts, the cards still to come in presentation order, and the prompt the round waits for. */
export function roundState(db, user, runId) {
  return stateOf(db, getRun(db, user, runId));
}

/** The card and occurrence a prompt id names, with its stored attempt once that occurrence was answered. */
function resolvePrompt(run, attempts, queue, promptId) {
  const byCard = new Map();
  for (const attempt of attempts) {
    if (!byCard.has(attempt.card_id)) byCard.set(attempt.card_id, []);
    byCard.get(attempt.card_id).push(attempt);
  }
  for (const cardId of run.cardIds) {
    const stored = byCard.get(cardId) ?? [];
    // every answered occurrence, plus the pending one while the card is still to come
    const occurrences = stored.length + (queue.includes(cardId) ? 1 : 0);
    for (let occurrence = 1; occurrence <= occurrences; occurrence += 1) {
      if (promptIdOf(run, cardId, occurrence) === promptId) {
        return { cardId, occurrence, stored: stored[occurrence - 1] ?? null };
      }
    }
  }
  return null;
}

/** One stored attempt as the attempt command reports it. */
function attemptResult(run, attempt, occurrence, replayed) {
  return {
    attemptId: attempt.id,
    attemptPromptId: promptIdOf(run, attempt.card_id, occurrence),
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
  };
}

/** The daily goal in force right now, read from the user row when the caller carries only an id. */
function currentDailyGoal(db, user) {
  const stored = typeof user === 'object' && user !== null && user.daily_goal !== undefined
    ? user.daily_goal
    : db.prepare('SELECT daily_goal FROM users WHERE id = ?').pluck().get(userIdOf(user));
  return effectiveDailyGoal(stored);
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

/**
 * Submit the answer to one prompt. The prompt id names one occurrence of one card: the current prompt is answered
 * exactly once even when the answer repeats the first attempt's text, an answered prompt replays its stored verdict
 * without writing, and any other prompt is stale. The first attempt decides the schedule and is the only scored one;
 * the single retry never is. The partial unique index keeps one first attempt per (run, card).
 */
export function submitAttempt(db, user, { runId, promptId, answer, now = new Date() } = {}) {
  return db.transaction(() => {
    const run = getRun(db, user, runId);
    const state = stateOf(db, run);
    const prompt = resolvePrompt(run, state.attempts, state.queue, String(promptId ?? ''));
    const submitted = gradeSpelling(answer, '').answer;

    if (prompt?.stored) {
      // A replay of an answered prompt: its stored verdict, nothing written, scheduled or scored again.
      if (prompt.stored.submitted_text === submitted) {
        return { ...state, ...attemptResult(run, prompt.stored, prompt.occurrence, true) };
      }
      throw new SpellingError(run.finishedAt ? 'run_finished' : 'prompt_stale', 409);
    }
    if (run.finishedAt) throw new SpellingError('run_finished', 409);
    // Only the prompt this round waits for may be answered: another tab may have advanced it already.
    if (!prompt || state.current !== prompt.cardId) throw new SpellingError('prompt_stale', 409);

    const graded = gradeSpelling(answer, expectedWord(db, run, prompt.cardId));
    const first = state.attempts.find((attempt) => attempt.card_id === prompt.cardId && attempt.first_attempt === 1);
    let info;
    try {
      // The retry is answered once whether or not it repeats the first answer, and repeats its schedule unchanged.
      // The first attempt also snapshots the daily goal in force now: settlement after midnight judges its answer day by
      // this target, not by one chosen later. A retry is never awarded, so it stores none.
      info = db.prepare(`INSERT INTO spelling_attempts
                         (run_id, user_id, card_id, first_attempt, submitted_text, correct, submitted_at,
                          schedule_strength, schedule_due_day, goal_at_answer)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(run.id, run.userId, prompt.cardId, first ? 0 : 1, graded.answer, graded.correct ? 1 : 0, now.toISOString(),
          first?.schedule_strength ?? null, first?.schedule_due_day ?? null, first ? null : currentDailyGoal(db, user));
    } catch (error) {
      // The partial unique index owns the one-first-attempt rule: a racing replay answers with that stored row.
      if (!/UNIQUE/.test(error.message)) throw error;
      const after = stateOf(db, run);
      const raced = after.attempts.find((row) => row.card_id === prompt.cardId && row.first_attempt === 1);
      return { ...after, ...attemptResult(run, raced, 1, true) };
    }
    if (!first) {
      const schedule = applyFirstAttempt(db, { userId: run.userId, cardId: prompt.cardId, correct: graded.correct, now });
      db.prepare('UPDATE spelling_attempts SET schedule_strength = ?, schedule_due_day = ?, eligible = ? WHERE id = ?')
        .run(schedule.strength, schedule.dueDay, schedule.eligible ? 1 : 0, info.lastInsertRowid);
    }
    const after = stateOf(db, run);
    const attempt = after.attempts.find((row) => row.id === info.lastInsertRowid);
    return { ...after, ...attemptResult(run, attempt, prompt.occurrence, false) };
  })();
}

/**
 * Finish a run as 'completed' or 'ended_early'. The first finishing call wins; repeats return that
 * same stored result without writing, and an ended or completed run never changes outcome afterwards.
 * Only an answered round can complete, and a completed run settles its spelling awards and records its
 * spelling practice day in the same transaction.
 */
export function finishRun(db, user, runId, outcome, { now = new Date() } = {}) {
  if (!['completed', 'ended_early'].includes(outcome)) throw new SpellingError('invalid_outcome', 400);
  return db.transaction(() => {
    const run = getRun(db, user, runId);
    if (run.finishedAt) return completionResult(db, run);
    // The engine owns this check, so a caller cannot complete a round the HTTP layer would refuse.
    if (outcome === 'completed' && roundQueue(run.cardIds, runAttempts(db, run)).length > 0) {
      throw new SpellingError('run_incomplete', 409);
    }
    const info = db.prepare(`UPDATE spelling_runs SET finished_at = ?, outcome = ?
                             WHERE id = ? AND user_id = ? AND finished_at IS NULL`)
      .run(now.toISOString(), outcome, run.id, run.userId);
    if (info.changes === 0) return completionResult(db, getRun(db, user, runId));
    if (outcome === 'completed') {
      const awards = settleRunAwards(db, run);
      recordSpellingAwardDays(db, userOf(user), awards, now);
      recordSpellingDay(db, userOf(user), now);
    }
    return completionResult(db, getRun(db, user, runId));
  })();
}

export const completeRun = (db, user, runId, options) => finishRun(db, user, runId, 'completed', options);
export const endRunEarly = (db, user, runId, options) => finishRun(db, user, runId, 'ended_early', options);
