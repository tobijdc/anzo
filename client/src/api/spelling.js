import { api } from './client.js';

// The spelling round (server/src/routes/spelling.js). Spelling is not a course: these calls read the bank and this
// learner's words only.
/**
 * { bank: {published, words}, scope?: {words, categoryCount, focusCount}, due, fresh, openRun: {id, startedAt} | null,
 *   canStart, reason }. `scope` is absent for an unrestricted account; its counts never name a category or a word. The
 * due and fresh counts are already limited to what this account may practise.
 */
export const getSpellingSummary = () => api('/spelling/summary');
/**
 * Start a round, or resume the open one: 201/200 { created, state } | 409 no_bank / no_scope_words / nothing_due /
 * no_cards. The body carries nothing: the account's stored selection alone decides what a new round may serve.
 */
export const startSpellingRun = () => api('/spelling/runs', { method: 'POST' });
/** The round as it stands: { run, answered, total, finished, current, promptError, result }. */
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
