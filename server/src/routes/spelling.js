// "Spelling": the child hears a word and types it back. A round is a pinned set of cards on the database
// (server/src/spelling/runs.js); this router only serves it. The answers stay here: an ungraded answer carries opaque
// clip URLs, never the word or its example sentence, and a word is named in a response only after its own attempt was
// graded. The one text an unanswered prompt carries is the card's own explanation (`current.clue`): it names the meaning
// without the spelling, it is the text the round pinned, and it changes no grade, no schedule and no prompt id. A prompt
// id names one occurrence in a round, not the word, so the delayed retry of a missed word is a new id.
import { Router } from 'express';
import { spellingTrack } from '../audio/clips.js';
import { spellingAnswerFits } from '../limits.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { gradeSpelling, spellingSegments } from '../spelling/grading.js';
import { selectRound } from '../spelling/queue.js';
import {
  candidatesFor, completeRun, currentBankRevision, endRunEarly, openRun, roundState, scopedBankCounts, SpellingError,
  spellingCategoryStats, startRun, submitAttempt,
} from '../spelling/runs.js';
import {
  catalogDigest, PackCatalogError, readSpellingCatalog, selectionVersion, spellingLevelsFile,
} from '../spelling/packs.js';
import { findUserById, spellingPracticePackIdsOf, spellingScopeOf } from '../lib/users.js';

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
 *
 * `clue` is the card's explanation as the round pinned it (or null): the only text a prompt carries ahead of its answer,
 * because it names the meaning and never the spelling. It is read off this occurrence's card and never off the live bank,
 * so an import during an open round changes nothing here. It stays out of the verdict, the schedule, `differences`,
 * `segments` and the prompt id: a child who opens it is graded exactly like one who does not.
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
  return { current: { promptId, lang: track, word, sentence, clue: card.clue ?? null }, promptError: null };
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
 * characters only when it was wrong. `segments` is the additional diagnosis on two axes: the alignment of the answer
 * and the expected form as code-point spans (a = the answer, b = the expected spelling), [] for a correct answer, and
 * null when the expected spelling cannot be resolved or the alignment budget is exceeded. `differences` and
 * `firstDifference` keep their position-by-position meaning, so they are not the segments and can be longer.
 */
function verdictOf(result) {
  const card = result.run.pinnedCards?.[result.cardId] ?? result.cards.find((entry) => entry?.cardId === result.cardId);
  const graded = card && !result.correct ? gradeSpelling(result.answer, card.word) : null;
  const segments = result.correct ? [] : graded ? spellingSegments(graded.answer, graded.expected) : null;
  return {
    attemptId: result.attemptId,
    promptId: result.attemptPromptId,
    firstAttempt: result.firstAttempt,
    correct: result.correct,
    answer: result.answer,
    expected: graded?.expected ?? null,
    firstDifference: graded?.firstDifference ?? null,
    differences: graded?.differences ?? [],
    segments,
    strength: result.strength,
    dueDay: result.dueDay,
    replayed: result.replayed,
  };
}

/** The catalog file for this request: config override when given, else the local file (or its env override). */
function catalogFile(ctx) {
  return ctx.config?.spellingLevelsFile ?? spellingLevelsFile();
}

/** Read the catalog once; a defective file is a returned error, never a silent fallback to the defaults. */
function loadCatalog(ctx) {
  try {
    return { catalog: readSpellingCatalog(catalogFile(ctx)) };
  } catch (err) {
    if (err instanceof PackCatalogError) return { error: err };
    throw err;
  }
}

/**
 * Whether this learner can practise now, and if not why not: no live bank at all (`no_bank`), the effective selection
 * (admin categories ∩ focus ∩ own choice) matches no live word (`no_scope_words`), every word in the effective selection
 * was seen and none is due yet (`nothing_due`), or nothing the engine would select (`no_cards`). A defective catalog with
 * an own selection is a readable unavailable state (`packs_unavailable`) instead of invented counts. An unfinished run is
 * always resumable. Counts, pools and the open run come from one read transaction.
 */
function bankState(db, user, now = new Date(), cat = null) {
  return db.transaction(() => {
    const live = liveCards(db);
    const row = findUserById(db, user.id);
    const open = openRun(db, user);
    const scope = scopedBankCounts(db, user.id, { includePractice: false });
    const practiceKeys = spellingPracticePackIdsOf(row);
    const hasPractice = practiceKeys !== null;
    if (hasPractice && cat?.error) {
      return {
        live, scope, due: 0, fresh: 0, open, reason: 'packs_unavailable',
        practice: { words: null, practised: null, canChoose: true, packCount: practiceKeys.length, unavailable: true },
      };
    }
    const effective = live > 0 ? scopedBankCounts(db, user.id, { catalog: cat?.catalog }) : null;
    const effectiveWords = live === 0 ? 0 : effective ? effective.words : live;
    const { due, fresh } = live > 0 ? candidatesFor(db, user.id, now, { catalog: cat?.catalog }) : { due: [], fresh: [] };
    const selectable = live > 0 && due.length + fresh.length > 0 && selectRound({ due, fresh }).cards.length > 0;
    const reason = live === 0 ? 'no_bank'
      : effectiveWords === 0 ? 'no_scope_words'
        : due.length + fresh.length === 0 ? 'nothing_due' : selectable ? null : 'no_cards';
    const practice = hasPractice ? {
      words: effectiveWords,
      practised: effectiveWords - fresh.length,
      canChoose: true,
      packCount: practiceKeys.length,
    } : null;
    return { live, scope, due: due.length, fresh: fresh.length, open, reason, practice };
  })();
}

function summaryOf(state) {
  const canStart = Boolean(state.open) || state.reason === null;
  return {
    bank: { published: state.live > 0, words: state.live },
    ...(state.scope ? { scope: state.scope } : {}),
    ...(state.practice ? { practice: state.practice } : {}),
    due: state.due,
    fresh: state.fresh,
    openRun: state.open ? { id: state.open.id, startedAt: state.open.startedAt } : null,
    canStart,
    reason: canStart ? null : state.reason,
  };
}

/**
 * The learner's package view for one account in one read snapshot: every package the admin release allows (also with
 * words 0, so the number of packages never reveals focus hits), each with its live and practised counts within the admin
 * release ∩ focus (before the own selection). The version is the opaque account-bound token of that whole state.
 */
function packsView(db, ctx, userId, catalog) {
  const user = findUserById(db, userId);
  if (!user) return null;
  const storedKeys = spellingPracticePackIdsOf(user) ?? [];
  const selectedSet = new Set(storedKeys);
  const mode = user.spelling_practice_pack_ids === null ? 'all' : 'selected';
  const scope = spellingScopeOf(user);
  const allowedLabel = (label) => scope.categories === null || scope.categories.includes(label);
  const stats = spellingCategoryStats(db, userId);
  const byCategory = new Map(stats.map((row) => [row.category, row]));
  const packs = catalog
    .filter((pack) => pack.labels.some(allowedLabel))
    .map((pack) => {
      const words = pack.labels.reduce((sum, label) => sum + (byCategory.get(label)?.words ?? 0), 0);
      const practised = pack.labels.reduce((sum, label) => sum + (byCategory.get(label)?.practised ?? 0), 0);
      return {
        key: pack.key,
        titleKey: pack.titleKey,
        words,
        practised,
        selected: mode === 'selected' && selectedSet.has(pack.key),
      };
    });
  const allowedWords = stats.reduce((sum, row) => sum + row.words, 0);
  const version = selectionVersion({
    secret: ctx.config?.sessionSecret,
    userId: user.id,
    categories: user.spelling_categories,
    focusCardIds: user.spelling_focus_card_ids,
    practicePackIds: user.spelling_practice_pack_ids,
    bankRevision: currentBankRevision(db),
    catalogDigest: catalogDigest(catalog),
  });
  return { mode, canChoose: true, version, allowedWords, packs };
}

/** Which package keys the account may actually select: released by the admin categories and holding at least one live
 * word within release ∩ focus. Unknown, unreleased and focusless keys are all the same 400. */
function selectableKeys(db, userId, catalog) {
  const user = findUserById(db, userId);
  if (!user) return new Set();
  const scope = spellingScopeOf(user);
  const allowedLabel = (label) => scope.categories === null || scope.categories.includes(label);
  const stats = spellingCategoryStats(db, userId);
  const byCategory = new Map(stats.map((row) => [row.category, row]));
  const keys = new Set();
  for (const pack of catalog) {
    const words = pack.labels.reduce((sum, label) => sum + (byCategory.get(label)?.words ?? 0), 0);
    if (pack.labels.some(allowedLabel) && words > 0) keys.add(pack.key);
  }
  return keys;
}

/** Strict shape check of PUT /api/spelling/packs/selection: no foreign fields, no empty/duplicate keys. */
function parseSelectionBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Object.keys(body).some((key) => !['mode', 'keys', 'version'].includes(key))) return null;
  if (body.mode === 'all') {
    if (Object.hasOwn(body, 'keys')) return null;
    return { mode: 'all', keys: null, version: body.version };
  }
  if (body.mode !== 'selected') return null;
  if (!Object.hasOwn(body, 'keys') || !Array.isArray(body.keys) || body.keys.length === 0) return null;
  const seen = new Set();
  for (const key of body.keys) {
    if (typeof key !== 'string' || key === '' || seen.has(key)) return null;
    seen.add(key);
  }
  return { mode: 'selected', keys: [...body.keys], version: body.version };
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
    res.json(summaryOf(bankState(db, req.user, new Date(), loadCatalog(ctx))));
  }));

  // The learner's own package choice, readable by every signed-in account (the admin only uses it, never bypasses it).
  // All numbers, the mode, titleKey constants and the opaque version; never words, labels or card ids. One read snapshot.
  r.get('/spelling/packs', handle((req, res) => {
    const cat = loadCatalog(ctx);
    if (cat.error) return res.status(503).json({ error: 'packs_unavailable' });
    const view = db.transaction(() => packsView(db, ctx, req.user.id, cat.catalog))();
    return res.json(view);
  }));

  // Replace the learner's own package choice (NULL for 'all', stored key list for 'selected'). Shape errors are one 400;
  // a missing/wrong/stale version is 409 before any membership check; unknown/unreleased/focusless keys are the same 400.
  // Everything is re-read inside one immediate transaction and the fresh view is returned.
  r.put('/spelling/packs/selection', handle((req, res) => {
    const cat = loadCatalog(ctx);
    if (cat.error) return res.status(503).json({ error: 'packs_unavailable' });
    const parsed = parseSelectionBody(req.body);
    if (!parsed) return res.status(400).json({ error: 'invalid_selection' });
    const outcome = db.transaction(() => {
      const freshCat = loadCatalog(ctx);
      if (freshCat.error) return { unavailable: true };
      const user = findUserById(db, req.user.id);
      if (!user) return { missing: true };
      const current = selectionVersion({
        secret: ctx.config?.sessionSecret,
        userId: user.id,
        categories: user.spelling_categories,
        focusCardIds: user.spelling_focus_card_ids,
        practicePackIds: user.spelling_practice_pack_ids,
        bankRevision: currentBankRevision(db),
        catalogDigest: catalogDigest(freshCat.catalog),
      });
      if (typeof parsed.version !== 'string' || parsed.version !== current) return { stale: true };
      if (parsed.mode === 'selected') {
        const selectable = selectableKeys(db, user.id, freshCat.catalog);
        if (parsed.keys.some((key) => !selectable.has(key))) return { invalid: true };
      }
      const stored = parsed.mode === 'all' ? null : JSON.stringify(parsed.keys);
      db.prepare('UPDATE users SET spelling_practice_pack_ids = ? WHERE id = ?').run(stored, user.id);
      return { view: packsView(db, ctx, user.id, freshCat.catalog) };
    }).immediate();
    if (outcome.unavailable) return res.status(503).json({ error: 'packs_unavailable' });
    if (outcome.missing) return res.status(401).json({ error: 'unauthenticated' });
    if (outcome.stale) return res.status(409).json({ error: 'selection_stale' });
    if (outcome.invalid) return res.status(400).json({ error: 'invalid_selection' });
    return res.json(outcome.view);
  }));

  // Empty body: start a round, or resume this learner's unfinished run (201 created, 200 resumed). The scope check and
  // the engine's start share one immediate transaction, so an import or an edit cannot slip between them and two
  // concurrent starts agree on 201 versus 200. A failure of the package catalog blocks only new rounds with an own
  // selection (503 packs_unavailable); resuming an open run works regardless.
  r.post('/spelling/runs', handle((req, res) => {
    const now = new Date();
    const outcome = db.transaction(() => {
      const opened = openRun(db, req.user);
      const cat = loadCatalog(ctx);
      try {
        const run = startRun(db, req.user, { now, catalog: cat.catalog, catalogError: cat.error });
        return { created: !opened || run.id !== opened.id, run };
      } catch (err) {
        if (err instanceof PackCatalogError) return { status: 503, error: 'packs_unavailable' };
        // The engine's own refusal: name the real reason from the bank this transaction reads.
        if (err instanceof SpellingError && err.code === 'no_cards') {
          return { reason: bankState(db, req.user, now, cat).reason ?? 'no_cards' };
        }
        throw err;
      }
    }).immediate();
    if (outcome.status) return res.status(outcome.status).json({ error: outcome.error });
    if (outcome.reason) return res.status(409).json({ error: outcome.reason });
    const { created, run } = outcome;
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
