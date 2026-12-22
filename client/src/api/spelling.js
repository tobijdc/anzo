import { api } from './client.js';

// The spelling round (server/src/routes/spelling.js). Spelling is not a course: these calls read the bank and this
// learner's words only.
/**
 * { bank: {published, words}, scope?: {words, categoryCount, focusCount}, practice?: {words, practised, canChoose,
 *   packCount, unavailable?}, due, fresh, openRun: {id, startedAt} | null, canStart, reason }.
 * `scope` is the admin dimensions only (absent for an unrestricted account); its counts never name a category or a word.
 * `practice` appears only when an own package choice is stored: words = effective live words after live cards ∩ admin
 * categories ∩ admin focus ∩ own packages, practised = those with at least one stored answer, packCount = stored key
 * count. A defective catalog with an own choice answers practice {words: null, practised: null, canChoose: true,
 * packCount, unavailable: true} and canStart false (an open run stays resumable), reason 'packs_unavailable'. Every
 * count is a number only. `reason` may also be 'packs_unavailable' after a 503 start; the due/fresh counts are already
 * limited to what this account may practise.
 */
export const getSpellingSummary = () => api('/spelling/summary');
/**
 * The learner's own package choice: { mode: 'all'|'selected', canChoose: true, version, allowedWords,
 *   packs: [{key, titleKey, words, practised, selected}] }. Every package released by the admin categories is listed
 * (also with words 0), with counts within release ∩ focus before the own choice; the titleKey is an i18n key constant.
 * 503 packs_unavailable when the local package catalog is defective.
 */
export const getSpellingPacks = () => api('/spelling/packs');
/**
 * Replace the own package choice: { mode: 'all', version } (no keys) or { mode: 'selected', keys: [...], version }.
 * Answers with the fresh view in the shape of GET /spelling/packs. 400 invalid_selection (shape, empty, duplicate,
 * unknown/unreleased/focusless key), 409 selection_stale (read again and confirm), 503 packs_unavailable (retry).
 */
export const putSpellingPacksSelection = (body) => api('/spelling/packs/selection', { method: 'PUT', body });
/**
 * Start a round, or resume the open one: 201/200 { created, state } | 409 no_bank / no_scope_words / nothing_due /
 * no_cards | 503 packs_unavailable (only a new round with an own choice while the catalog is defective). The body
 * carries nothing: the account's stored selection alone decides what a new round may serve.
 */
export const startSpellingRun = () => api('/spelling/runs', { method: 'POST' });
/**
 * The round as it stands: { run, answered, total, finished, current, promptError, result }. `current` is
 * { promptId, lang, word, sentence, clue } — `clue` is the explanation the round pinned for that card (string) or `null`,
 * text only, and never part of the grade. A newer field may be missing on an older server: treat that as `null`.
 */
export const getSpellingRun = (runId) => api(`/spelling/runs/${encodeURIComponent(runId)}`);
/** { attempt, state } — the verdict, then the round whose current prompt is the next one; 409 prompt_stale / run_finished. */
export const postSpellingAttempt = (runId, promptId, answer) =>
  api(`/spelling/runs/${encodeURIComponent(runId)}/attempt`, { method: 'POST', body: { promptId, answer } });
/** { result, replayed } once nothing is left; 409 run_incomplete. */
export const completeSpellingRun = (runId) =>
  api(`/spelling/runs/${encodeURIComponent(runId)}/complete`, { method: 'POST' });
/** { result, replayed } of a round ended early; settles nothing, and a repeat answers with the stored outcome. */
export const endSpellingRun = (runId) =>
  api(`/spelling/runs/${encodeURIComponent(runId)}/end`, { method: 'POST' });
