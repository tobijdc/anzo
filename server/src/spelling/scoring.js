// Spelling scoring: a run's eligible first attempts are awarded when it completes, on the Amsterdam day of completion.
// One due word is one award, and a learner has at most ten awards a day across every bank and revision. The attempt rows
// are the ledger, so a replay reads the stored awards.
import { amsterdamDate, SPELLING_DAILY_CAP, XP_SPELLING_DUE } from '../lib/gamification.js';

/** Award this run's eligible first attempts, in stored order. Must run inside the completion transaction. */
export function settleRunAwards(db, run, { now = new Date() } = {}) {
  const day = amsterdamDate(now);
  const eligible = db.prepare(`SELECT id, card_id FROM spelling_attempts
                               WHERE run_id = ? AND user_id = ? AND first_attempt = 1 AND correct = 1
                                 AND eligible = 1 AND awarded_day IS NULL
                               ORDER BY id`).all(run.id, run.userId);
  if (eligible.length === 0) return [];

  const awardedToday = db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE user_id = ? AND awarded_day = ?')
    .pluck().get(run.userId, day);
  let remaining = Math.max(0, SPELLING_DAILY_CAP - awardedToday);
  if (remaining === 0) return [];

  const award = db.prepare(`UPDATE spelling_attempts SET awarded_day = ?, award_rank = ?
                            WHERE id = ? AND awarded_day IS NULL`);
  const awards = [];
  let rank = awardedToday;
  for (const attempt of eligible) {
    if (remaining === 0) break;
    rank += 1;
    if (award.run(day, rank, attempt.id).changes !== 1) continue;
    remaining -= 1;
    awards.push({ attemptId: attempt.id, cardId: attempt.card_id, day, points: XP_SPELLING_DUE });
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
  return {
    ...run,
    awards,
    points: awards.reduce((total, award) => total + award.points, 0),
    practiceDay: run.outcome === 'completed' && run.finishedAt ? amsterdamDate(new Date(run.finishedAt)) : null,
  };
}
