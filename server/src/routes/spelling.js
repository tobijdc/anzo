// "Spelling": the child hears a word and types it back. A round is a pinned set of cards on the database
// (server/src/spelling/runs.js); this router only serves it. The answers stay here: an ungraded answer carries opaque
// clip URLs, never the word or its example sentence, and a word is named in a response only after its own attempt was
// graded. A prompt id names one occurrence in a round, not the word, so the delayed retry of a missed word is a new id.
import { Router } from 'express';
import { spellingTrack } from '../audio/clips.js';
import { spellingAnswerFits } from '../limits.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { gradeSpelling } from '../spelling/grading.js';
import { selectRound } from '../spelling/queue.js';
import {
  candidatesFor, completeRun, endRunEarly, openRun, roundState, SpellingError, startRun, submitAttempt,
} from '../spelling/runs.js';

const liveCards = (db) => db.prepare('SELECT COUNT(*) FROM spelling_cards WHERE archived = 0').pluck().get();

/**
 * { audio, audioSlow } of one spoken text in the run's own bank revision, or two nulls when that revision's store has no
 * clip for it. The legacy manifest fallback keeps pre-migration runs playable.
 */
function clipPair(audio, revision, track, text) {
  const both = audio?.spellingBoth?.(revision, track, text) ?? audio?.both?.(track, text) ?? null;
  return { audio: both?.audio ?? null, audioSlow: both?.audioSlow ?? null };
}

/**
 * The prompt of a card occurrence, or promptError 'audio_missing' when a clip it needs is not on disk. It never falls
 * back to the typed word or to another card's audio.
 */
function promptOf(run, card, promptId, audio) {
  let track = null;
  try {
    track = spellingTrack(card.locale);
  } catch {
    // a bank row whose locale has no two-letter audio track: its clips cannot exist
  }
  const word = track ? clipPair(audio, run.bankRevision, track, card.word) : { audio: null, audioSlow: null };
  const sentenceText = card.exampleSentence ?? '';
  const sentence = track && sentenceText ? clipPair(audio, run.bankRevision, track, sentenceText) : null;
  const complete = (pair) => Boolean(pair?.audio && pair.audioSlow);
  if (!complete(word) || (sentence && !complete(sentence))) return { current: null, promptError: 'audio_missing' };
  // lang: the two-letter track of the card's language, for the input's keyboard and spell-checking
  return { current: { promptId, lang: track, word, sentence }, promptError: null };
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
 * The client-facing state of a round: its own row, how many answers are stored, how many prompts the round holds
 * (answered ones plus the queue, which grows by one when a miss is scheduled to come back), the current prompt (clip
 * URLs and its per-occurrence id) or the prompt error, and the stored result once finished. Reading changes nothing.
 */
function serializeState(state, audio) {
  const { run: row, attempts } = state;
  const run = {
    id: row.id,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    outcome: row.outcome,
    finished: Boolean(row.finishedAt),
  };
  const base = { run, answered: attempts.length, total: attempts.length + state.queue.length, finished: run.finished };
  if (run.finished) return { ...base, current: null, promptError: null, result: resultOf(row, attempts) };
  if (!state.current) return { ...base, current: null, promptError: null, result: null };
  const card = state.cards.find((entry) => entry?.cardId === state.current);
  if (!card) return { ...base, current: null, promptError: 'card_missing', result: null };
  return { ...base, ...promptOf(state.run, card, state.promptId, audio), result: null };
}

/** The read-only state of a round, as one read of the run. */
const stateOf = (db, audio, user, runId) => serializeState(roundState(db, user, runId), audio);

/**
 * The verdict of one attempt command result: the stored attempt, with the expected spelling and the differing
 * characters only when it was wrong.
 */
function verdictOf(result) {
  const card = result.run.pinnedCards?.[result.cardId] ?? result.cards.find((entry) => entry?.cardId === result.cardId);
  const graded = card && !result.correct ? gradeSpelling(result.answer, card.word) : null;
  return {
    attemptId: result.attemptId,
    promptId: result.attemptPromptId,
    firstAttempt: result.firstAttempt,
    correct: result.correct,
    answer: result.answer,
    expected: graded?.expected ?? null,
    firstDifference: graded?.firstDifference ?? null,
    differences: graded?.differences ?? [],
    strength: result.strength,
    dueDay: result.dueDay,
    replayed: result.replayed,
  };
}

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
    if (!spellingAnswerFits(answer)) return res.status(400).json({ error: 'invalid_answer' });

    const result = submitAttempt(db, req.user, { runId: req.params.id, promptId, answer });
    return res.json({ attempt: verdictOf(result), state: serializeState(result, ctx.audio) });
  }));

  // Finish the round; only an answered round may complete. A repeat answers with the stored result.
  r.post('/spelling/runs/:id/complete', handle((req, res) => {
    const state = roundState(db, req.user, req.params.id);
    const replayed = Boolean(state.run.finishedAt);
    const finished = replayed ? state.run : completeRun(db, req.user, state.run.id);
    return res.json({ result: resultOf(finished, state.attempts), replayed });
  }));

  // End this round early: the way out of a run whose prompt cannot be served. No awards are settled and no practice day
  // is recorded; only /complete settles. A repeat answers with the stored outcome.
  r.post('/spelling/runs/:id/end', handle((req, res) => {
    const state = roundState(db, req.user, req.params.id);
    const replayed = Boolean(state.run.finishedAt);
    const finished = replayed ? state.run : endRunEarly(db, req.user, state.run.id);
    return res.json({ result: resultOf(finished, state.attempts), replayed });
  }));

  return r;
}
