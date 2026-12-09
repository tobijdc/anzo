// Spelling scoring: a run's eligible first attempts are awarded when it completes, each on the Amsterdam day of its own
// answer. One eligible word (a correct first attempt, due or new) is one award, and a learner has at most ten awards a
// day across every bank and revision. The attempt rows are the ledger, so a replay reads the stored awards.
import { amsterdamDate, SPELLING_DAILY_CAP, XP_SPELLING_DUE } from '../lib/gamification.js';

/**
 * Award this run's eligible first attempts (a correct first attempt, due or new), in stored order, each on the
 * Amsterdam day it was answered. A round that spans midnight therefore spends each day's own remaining allowance.
 * Must run inside the completion transaction.
 */
export function settleRunAwards(db, run) {
  const eligible = db.prepare(`SELECT id, card_id, submitted_at, goal_at_answer FROM spelling_attempts
                               WHERE run_id = ? AND user_id = ? AND first_attempt = 1 AND correct = 1
                                 AND eligible = 1 AND awarded_day IS NULL
                               ORDER BY id`).all(run.id, run.userId);
  if (eligible.length === 0) return [];

  const awardedOn = db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE user_id = ? AND awarded_day = ?');
  const award = db.prepare(`UPDATE spelling_attempts SET awarded_day = ?, award_rank = ?
                            WHERE id = ? AND awarded_day IS NULL`);
  const ranks = new Map(); // Amsterdam day -> words awarded on it so far
  const awards = [];
  for (const attempt of eligible) {
    const day = amsterdamDate(new Date(attempt.submitted_at));
    const rank = ranks.get(day) ?? awardedOn.pluck().get(run.userId, day);
    if (rank >= SPELLING_DAILY_CAP) continue; // that day is full; a later day of this run still has its own slots
    if (award.run(day, rank + 1, attempt.id).changes !== 1) continue;
    ranks.set(day, rank + 1);
    awards.push({
      attemptId: attempt.id, cardId: attempt.card_id, day, points: XP_SPELLING_DUE, goal: attempt.goal_at_answer,
    });
  }
  return awards;
}

/** The stored result of a finished run: its run row, its awards and the spelling practice day (completed runs only). */
export function completionResult(db, run) {
  const awards = db.prepare(`SELECT id AS attemptId, card_id AS cardId, awarded_day AS day
                             FROM spelling_attempts
                             WHERE run_id = ? AND user_id = ? AND awarded_day IS NOT NULL
                             ORDER BY id`).all(run.id, run.userId)
    .map((row) => ({ ...row, points: XP_SPELLING_DUE }));
  // The prompt secret is private to the server: it keys prompt ids, so it never travels with a result.
  const { promptSecret, ...publicRun } = run;
  return {
    ...publicRun,
    awards,
    points: awards.reduce((total, award) => total + award.points, 0),
    practiceDay: run.outcome === 'completed' && run.finishedAt ? amsterdamDate(new Date(run.finishedAt)) : null,
  };
}
