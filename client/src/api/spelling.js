import { api } from './client.js';

// The spelling round (server/src/routes/spelling.js). Spelling is not a course: these calls read the bank and this
// learner's words only.
/** { bank: {published, words}, due, fresh, openRun: {id, startedAt} | null, canStart, reason } */
export const getSpellingSummary = () => api('/spelling/summary');
/** Start a round, or resume the open one: 201/200 { created, state } | 409 no_bank / nothing_due / no_cards. */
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
