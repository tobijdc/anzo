// XP and time per calendar day (Europe/Amsterdam), today's XP against the daily goal, and the days the goal was
// reached. SQLite has no time zones: rows are read by instant and grouped by amsterdamDate() here.
import { amsterdamDate, effectiveDailyGoal, previousDate, XP_SPELLING_DUE } from './gamification.js';

const DAY_MS = 86_400_000;

/**
 * Completed lessons and practice sessions of a user since `fromDay` (Amsterdam, inclusive), as
 * [{ kind: 'lesson'|'practice', day, xp, at, durationS|null }].
 */
export function activityRows(db, userId, fromDay) {
  // Rows from a day earlier than needed (UTC vs Amsterdam), filtered by the Amsterdam day.
  const since = new Date(Date.parse(`${fromDay}T00:00:00Z`) - DAY_MS).toISOString();
  const lessons = db.prepare(`SELECT xp, completed_at AS at, started_at FROM lesson_completions
                              WHERE user_id = ? AND completed_at >= ? AND lesson_id IS NOT NULL`).all(userId, since);
  const practice = db.prepare(`SELECT xp, finished_at AS at, started_at FROM practice_sessions
                               WHERE user_id = ? AND finished_at IS NOT NULL AND finished_at >= ?`).all(userId, since);
  const dur = (r) => (r.started_at ? Math.round((Date.parse(r.at) - Date.parse(r.started_at)) / 1000) : null);
  return [
    ...lessons.map((r) => ({ kind: 'lesson', xp: r.xp, at: r.at, durationS: dur(r) })),
    ...practice.map((r) => ({ kind: 'practice', xp: r.xp, at: r.at, durationS: dur(r) })),
  ].map((r) => ({ ...r, day: amsterdamDate(new Date(r.at)) })).filter((r) => r.day >= fromDay);
}

/**
 * The Amsterdam days on which a spelling round was completed since `fromDay` (inclusive): a spelling practice day even
 * when the round awarded nothing. An open or early-ended run is not a practice day. The daily_goal_days row alone cannot
 * answer this: a day with both course work and spelling has spelling_only = 0.
 */
export function spellingPracticeDays(db, userId, fromDay) {
  const since = new Date(Date.parse(`${fromDay}T00:00:00Z`) - DAY_MS).toISOString();
  return new Set(db.prepare(`SELECT finished_at AS at FROM spelling_runs
                             WHERE user_id = ? AND outcome = 'completed' AND finished_at >= ?`)
    .all(userId, since)
    .map((r) => amsterdamDate(new Date(r.at)))
    .filter((day) => day >= fromDay));
}

/** Spelling points earned on an Amsterdam day: five per awarded word (a correct first attempt, due or new). */
export function spellingXpOnDay(db, userId, day) {
  const awarded = db.prepare('SELECT COUNT(*) FROM spelling_attempts WHERE user_id = ? AND awarded_day = ?')
    .pluck().get(userId, day);
  return awarded * XP_SPELLING_DUE;
}

function courseXpOnDay(db, userId, day) {
  return activityRows(db, userId, day).filter((r) => r.day === day).reduce((s, r) => s + r.xp, 0);
}

/** XP for the daily goal on the Amsterdam day of `now`: lessons + practice + awarded spelling words. */
export function todayXp(db, userId, now = new Date()) {
  const today = amsterdamDate(now);
  return courseXpOnDay(db, userId, today) + spellingXpOnDay(db, userId, today);
}

/** The last `n` Amsterdam days up to today, oldest first. */
export function lastDays(n, now = new Date()) {
  const days = [amsterdamDate(now)];
  while (days.length < n) days.unshift(previousDate(days[0]));
  return days;
}

/** { goal, chosen, xp, reached } for today. */
export function dailyGoalToday(db, user, now = new Date()) {
  const goal = effectiveDailyGoal(user.daily_goal);
  const xp = todayXp(db, user.id, now);
  return { goal, chosen: user.daily_goal != null, xp, reached: xp >= goal };
}

/** The day's XP as known: the activity now, never less than the row already stored for that day (legacy history). */
function dayXpWithRecord(db, userId, day, xp) {
  const stored = db.prepare('SELECT xp FROM daily_goal_days WHERE user_id = ? AND day = ?').pluck().get(userId, day);
  return Math.max(xp, stored ?? 0);
}

/**
 * Write the goal row of one day that reached its goal (or refresh a row already stored for it). The row stores the
 * target that was reached, so a day practised under a higher goal and lowered later counts once its points reach the
 * lower one. A day whose goal was reached only with spelling points stays spelling_only, so the goal-week badge ignores
 * it; any day with course XP has the flag at 0, whichever came first (a course day is never turned into a
 * spelling-only one). The stored target decides whether the row is a genuine receipt: an old row
 * whose xp never reached its own goal was not reached, while a reached row keeps its goal and reached_at.
 * Returns reachedNow: true exactly when this write is the day's first reach of the goal.
 */
function writeGoalDay(db, { userId, day, goal, xp, hadCourseXp, now }) {
  const existing = db.prepare('SELECT goal, xp FROM daily_goal_days WHERE user_id = ? AND day = ?').get(userId, day);
  const dayXp = Math.max(xp, existing?.xp ?? 0);
  if (!existing) {
    if (dayXp < goal) return false;
    db.prepare(`INSERT INTO daily_goal_days (user_id, day, goal, xp, reached_at, spelling_only)
                VALUES (?, ?, ?, ?, ?, ?)`)
      .run(userId, day, goal, dayXp, now.toISOString(), hadCourseXp ? 0 : 1);
    return true;
  }
  const reachedBefore = existing.xp >= existing.goal;
  const reachedNow = !reachedBefore && dayXp >= goal;
  if (!reachedNow) {
    db.prepare(`UPDATE daily_goal_days
                SET xp = ?, spelling_only = CASE WHEN ? = 1 THEN 0 ELSE spelling_only END
                WHERE user_id = ? AND day = ?`)
      .run(dayXp, hadCourseXp ? 1 : 0, userId, day);
    return false;
  }
  // The day's first reach, at the target it reaches: a row written under a higher goal would keep that goal otherwise.
  db.prepare(`UPDATE daily_goal_days
              SET goal = ?, xp = ?, spelling_only = CASE WHEN ? = 1 THEN 0 ELSE spelling_only END, reached_at = ?
              WHERE user_id = ? AND day = ?`)
    .run(goal, dayXp, hadCourseXp ? 1 : 0, now.toISOString(), userId, day);
  return true;
}

/**
 * After XP was earned: if today's XP reaches the goal and today is not recorded yet, record it.
 * Returns { goal, xp, reached, reachedNow } (reachedNow: true exactly once per day, for the celebration).
 * The row is spelling_only only when spelling points alone brought the day to its goal: any day with course XP, even
 * below the goal, is a course day (0), whichever of the two came first.
 */
export function recordDailyGoal(db, user, now = new Date()) {
  const day = amsterdamDate(now);
  const goal = effectiveDailyGoal(user.daily_goal);
  const xp = dayXpWithRecord(db, user.id, day, todayXp(db, user.id, now));
  const hadCourseXp = courseXpOnDay(db, user.id, day) > 0;
  const reachedNow = writeGoalDay(db, { userId: user.id, day, goal, xp, hadCourseXp, now });
  return { goal, xp, reached: xp >= goal, reachedNow };
}

/**
 * A completed spelling round is a spelling practice day, even when it awards nothing. An open or early-ended run is not.
 * The round itself records that day (spelling_runs); a goal row is written only by a real reach, never to mark practice.
 */
export function recordSpellingDay(db, user, now = new Date()) {
  const day = amsterdamDate(now);
  const goal = effectiveDailyGoal(user.daily_goal);
  const xp = dayXpWithRecord(db, user.id, day, todayXp(db, user.id, now));
  const hadCourseXp = courseXpOnDay(db, user.id, day) > 0;
  const reachedNow = writeGoalDay(db, { userId: user.id, day, goal, xp, hadCourseXp, now });
  return { goal, xp, reached: xp >= goal, reachedNow, practised: true };
}

/**
 * At settlement, record goal attainment of every Amsterdam day on which an award was earned, independently of the day
 * the round is completed: a Sunday answer settled after midnight still reaches Sunday's goal, judged by the target that
 * was in force when its answers were given. The completion day itself is judged by the target now in force, so lowering
 * the goal that day still counts. A target chosen after an answer day is over never retroactively decides that day; an
 * answer from before this snapshot existed (or a caller without one) falls back to the current target. Returns the days
 * this write reached for the first time.
 */
export function recordSpellingAwardDays(db, user, awards, now = new Date()) {
  const current = effectiveDailyGoal(user.daily_goal);
  const today = amsterdamDate(now);
  // One target per answer day: the last snapshot stored with an awarded answer of that day (a goal changed mid-day is
  // judged by the target its later answers saw). A snapshot-less award keeps the later known value of its day.
  const targets = new Map();
  for (const award of awards) {
    const prior = targets.get(award.day) ?? null;
    targets.set(award.day, award.goal ?? prior);
  }
  const reached = [];
  for (const [day, snapshot] of targets) {
    const goal = day < today ? snapshot ?? current : current;
    const courseXp = courseXpOnDay(db, user.id, day);
    const xp = dayXpWithRecord(db, user.id, day, courseXp + spellingXpOnDay(db, user.id, day));
    if (writeGoalDay(db, { userId: user.id, day, goal, xp, hadCourseXp: courseXp > 0, now })) reached.push(day);
  }
  return reached;
}

/** The last 7 days: [{ day, xp, reached }] (reached = the goal was reached that day, by the goal of that day). */
export function goalWeek(db, user, now = new Date()) {
  const days = lastDays(7, now);
  const xp = new Map(days.map((d) => [d, 0]));
  for (const r of activityRows(db, user.id, days[0])) if (xp.has(r.day)) xp.set(r.day, xp.get(r.day) + r.xp);
  const records = new Map(db.prepare('SELECT day, goal, spelling_only FROM daily_goal_days WHERE user_id = ? AND day >= ?')
    .all(user.id, days[0]).map((r) => [r.day, r]));
  return days.map((d) => {
    const dayXp = xp.get(d) + spellingXpOnDay(db, user.id, d);
    const record = records.get(d);
    const reached = Boolean(record) && (record.spelling_only === 0 || dayXp >= record.goal);
    return { day: d, xp: dayXp, reached };
  });
}
