// "Spelling": the child hears a word and types it back. A round is a pinned set of cards on the database
// (server/src/spelling/runs.js); this router only serves it. The answers stay here: an ungraded answer carries opaque
// clip URLs, never the word or its example sentence, and a word is named in a response only after its own attempt was
// graded. A prompt id names one occurrence in a round, not the word, so the delayed retry of a missed word is a new id.
import { createHash } from 'node:crypto';
import { Router } from 'express';
import { spellingTrack } from '../audio/clips.js';
import { answerFits } from '../content/grading.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { gradeSpelling } from '../spelling/grading.js';
import { selectRound } from '../spelling/queue.js';
import {
  candidatesFor, completeRun, getRun, openRun, roundState, runAttempts, SpellingError,
  startRun, submitAttempt,
} from '../spelling/runs.js';

const liveCards = (db) => db.prepare('SELECT COUNT(*) FROM spelling_cards WHERE archived = 0').pluck().get();

/** The id of one occurrence of a card in a run. Hashed, so it never names the card or how often it came back. */
function promptIdOf(runId, cardId, occurrence) {
  return createHash('sha1').update(`${runId}\u0000${cardId}\u0000${occurrence}`).digest('hex').slice(0, 16);
}

/** The stored attempts per card, oldest first. */
function attemptsByCard(attempts) {
  const byCard = new Map();
  for (const attempt of attempts) {
    if (!byCard.has(attempt.card_id)) byCard.set(attempt.card_id, []);
    byCard.get(attempt.card_id).push(attempt);
  }
  return byCard;
}

/** Which card and which occurrence of it a submitted prompt id names, or null when it names no prompt of this run. */
function resolvePrompt(run, queue, byCard, promptId) {
  for (const cardId of run.cardIds) {
    const stored = byCard.get(cardId) ?? [];
    // every answered occurrence, plus the pending one while the card is still to come
    const occurrences = stored.length + (queue.includes(cardId) ? 1 : 0);
    for (let occurrence = 1; occurrence <= occurrences; occurrence += 1) {
      if (promptIdOf(run.id, cardId, occurrence) === promptId) {
        return { cardId, occurrence, stored: stored[occurrence - 1] ?? null };
      }
    }
  }
  return null;
}

/** { audio, audioSlow } of one spoken text, or two nulls when the manifest has no clip for it. */
function clipPair(audio, track, text) {
  const both = audio?.both?.(track, text) ?? null;
  return { audio: both?.audio ?? null, audioSlow: both?.audioSlow ?? null };
}

/**
 * The prompt of a card occurrence, or promptError 'audio_missing' when a clip it needs is not on disk. It never falls
 * back to the typed word or to another card's audio.
 */
function promptOf(run, card, occurrence, audio) {
  let track = null;
  try {
    track = spellingTrack(card.locale);
  } catch {
    // a bank row whose locale has no two-letter audio track: its clips cannot exist
  }
  const word = track ? clipPair(audio, track, card.word) : { audio: null, audioSlow: null };
  const sentenceText = card.exampleSentence ?? '';
  const sentence = track && sentenceText ? clipPair(audio, track, sentenceText) : null;
  const complete = (pair) => Boolean(pair?.audio && pair.audioSlow);
  if (!complete(word) || (sentence && !complete(sentence))) return { current: null, promptError: 'audio_missing' };
  // lang: the two-letter track of the card's language, for the input's keyboard and spell-checking
  return { current: { promptId: promptIdOf(run.id, card.cardId, occurrence), lang: track, word, sentence }, promptError: null };
}

const resultOf = (run, attempts) => ({
  runId: run.id,
  outcome: run.outcome,
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  answered: attempts.length,
  correct: attempts.filter((attempt) => attempt.correct === 1).length,
});

/**
 * The read-only state of a round: its own row, how many answers are stored, how many prompts the round holds (answered
 * ones plus the queue, which grows by one when a miss is scheduled to come back), the current prompt (clip URLs and its
 * per-occurrence id) or the prompt error, and the stored result once finished. Reading starts and changes nothing.
 */
function stateOf(db, audio, user, runId) {
  const state = roundState(db, user, runId);
  const attempts = runAttempts(db, state.run);
  const run = {
    id: state.run.id,
    startedAt: state.run.startedAt,
    finishedAt: state.run.finishedAt,
    outcome: state.run.outcome,
    finished: Boolean(state.run.finishedAt),
  };
  const base = { run, answered: attempts.length, total: attempts.length + state.queue.length, finished: run.finished };
  if (run.finished) return { ...base, current: null, promptError: null, result: resultOf(state.run, attempts) };
  if (!state.current) return { ...base, current: null, promptError: null, result: null };
  const card = state.cards.find((entry) => entry?.cardId === state.current);
  if (!card) return { ...base, current: null, promptError: 'card_missing', result: null };
  const occurrence = (attemptsByCard(attempts).get(state.current)?.length ?? 0) + 1;
  return { ...base, ...promptOf(state.run, card, occurrence, audio), result: null };
}

/** A graded answer, with the expected spelling and the differing characters only when it was wrong. */
function verdictOf(state, attempts, attempt, occurrence, replayed) {
  const card = state.run.pinnedCards?.[attempt.card_id] ?? state.cards.find((entry) => entry?.cardId === attempt.card_id);
  const graded = card ? gradeSpelling(attempt.submitted_text, card.word) : null;
  const correct = attempt.correct === 1;
  return {
    attemptId: attempt.id,
    promptId: promptIdOf(state.run.id, attempt.card_id, occurrence),
    firstAttempt: attempt.first_attempt === 1,
    correct,
    answer: attempt.submitted_text,
    expected: correct ? null : graded?.expected ?? null,
    firstDifference: correct ? null : graded?.firstDifference ?? null,
    differences: correct ? [] : graded?.differences ?? [],
    strength: attempt.schedule_strength ?? null,
    dueDay: attempt.schedule_due_day ?? null,
    replayed,
  };
}

const occurrenceOf = (byCard, attempt) => byCard.get(attempt.card_id).findIndex((row) => row.id === attempt.id) + 1;

/**
 * Whether this learner can practise now, and if not why not: no bank at all (`no_bank`), every word seen and none due
 * yet (`nothing_due`), or nothing the engine would select (`no_cards`). An unfinished run is always resumable.
 */
function bankState(db, user, now = new Date()) {
  const live = liveCards(db);
  const { due, fresh } = live > 0 ? candidatesFor(db, user.id, now) : { due: [], fresh: [] };
  const open = openRun(db, user);
  const selectable = live > 0 && due.length + fresh.length > 0 && selectRound({ due, fresh }).cards.length > 0;
  const reason = live === 0 ? 'no_bank' : due.length + fresh.length === 0 ? 'nothing_due' : selectable ? null : 'no_cards';
  return { live, due: due.length, fresh: fresh.length, open, reason };
}

function summaryOf(state) {
  const canStart = Boolean(state.open) || state.reason === null;
  return {
    bank: { published: state.live > 0, words: state.live },
    due: state.due,
    fresh: state.fresh,
    openRun: state.open ? { id: state.open.id, startedAt: state.open.startedAt } : null,
    canStart,
    reason: canStart ? null : state.reason,
  };
}

// Spelling is not a course: every learner with no course at all practises from the same bank, and nothing here reads
// enrolments, the lesson programme, XP or the daily goal.
export function spellingRoutes(ctx) {
  const { db } = ctx;
  const r = Router();
  r.use('/spelling', requireAuth(db));

  const handle = (fn) => (req, res, next) => {
    try {
      fn(req, res);
    } catch (err) {
      if (err instanceof SpellingError) return res.status(err.status).json({ error: err.code });
      next(err);
    }
  };

  r.get('/spelling/summary', handle((req, res) => {
    res.json(summaryOf(bankState(db, req.user)));
  }));

  // Empty body: start a round, or resume this learner's unfinished run (201 created, 200 resumed).
  r.post('/spelling/runs', handle((req, res) => {
    const state = bankState(db, req.user);
    const resumed = Boolean(state.open);
    if (!resumed && state.reason) return res.status(409).json({ error: state.reason });
    const run = startRun(db, req.user);
    const created = !resumed || run.id !== state.open.id;
    return res.status(created ? 201 : 200).json({ created, state: stateOf(db, ctx.audio, req.user, run.id) });
  }));

  r.get('/spelling/runs/:id', handle((req, res) => {
    res.json(stateOf(db, ctx.audio, req.user, req.params.id));
  }));

  // body { promptId, answer } — the verdict, then the state whose current prompt is the next one to answer.
  r.post('/spelling/runs/:id/attempt', handle((req, res) => {
    const { promptId, answer } = req.body ?? {};
    if (typeof promptId !== 'string' || promptId === '') return res.status(400).json({ error: 'invalid_prompt' });
    if (typeof answer !== 'string' || !answerFits(answer)) return res.status(400).json({ error: 'invalid_answer' });

    const run = getRun(db, req.user, req.params.id);
    const state = roundState(db, req.user, run.id);
    const byCard = attemptsByCard(runAttempts(db, run));
    const resolved = resolvePrompt(run, state.queue, byCard, promptId);
    const stored = resolved?.stored;

    if (stored && gradeSpelling(answer, '').answer === stored.submitted_text) {
      return res.json({
        attempt: verdictOf(state, byCard, stored, resolved.occurrence, true),
        state: stateOf(db, ctx.audio, req.user, run.id),
      });
    }
    if (run.finishedAt) return res.status(409).json({ error: 'run_finished' });
    if (!resolved) return res.status(409).json({ error: 'prompt_stale' });
    const { cardId } = resolved;
    if (stored || state.current !== cardId) return res.status(409).json({ error: 'prompt_stale' });

    const result = submitAttempt(db, req.user, { runId: run.id, cardId, answer });
    const attempts = runAttempts(db, run);
    const nextByCard = attemptsByCard(attempts);
    const attempt = attempts.find((row) => row.id === result.attemptId);
    return res.json({
      attempt: verdictOf(state, nextByCard, attempt, occurrenceOf(nextByCard, attempt), result.replayed),
      state: stateOf(db, ctx.audio, req.user, run.id),
    });
  }));

  // Finish the round; only when the engine requires nothing further. A repeat answers with the stored result.
  r.post('/spelling/runs/:id/complete', handle((req, res) => {
    const run = getRun(db, req.user, req.params.id);
    if (run.finishedAt) return res.json({ result: resultOf(run, runAttempts(db, run)), replayed: true });
    const { current } = roundState(db, req.user, run.id);
    if (current) return res.status(409).json({ error: 'run_incomplete' });
    const finished = completeRun(db, req.user, run.id);
    return res.json({ result: resultOf(finished, runAttempts(db, finished)), replayed: false });
  }));

  return r;
}
