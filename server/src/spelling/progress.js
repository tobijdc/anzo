// Spelling progress: the first attempt of a card in a round is the only one that moves its schedule.
// Strength and due days follow lib/gamification.js; a missed word is back on the next Amsterdam day.
import { amsterdamDate, nextStrength, dueDay } from '../lib/gamification.js';

/** The progress row a card should have after this round's first attempt, or { strength, dueDay } for a new card. */
export function scheduleFirstAttempt(progress, correct, now = new Date()) {
  if (!correct) return { strength: 1, dueDay: dueDay(1, now) };
  const strength = nextStrength(progress?.strength ?? 0, true);
  return { strength, dueDay: dueDay(strength, now) };
}

/** Stored progress for a user and card, as { strength, dueDay }, or null when the card is new. */
export function readProgress(db, userId, cardId) {
  const row = db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?')
    .get(userId, cardId);
  return row ? { strength: row.strength, dueDay: row.due_day } : null;
}

/** Apply a round's first attempt to spelling_progress. Later attempts in the round must not call this. */
export function applyFirstAttempt(db, { userId, cardId, correct, now = new Date() }) {
  const progress = readProgress(db, userId, cardId);
  // Capture eligibility before the schedule moves: a correct first attempt on a card that was already due right now.
  const eligible = Boolean(correct && progress && progress.dueDay <= amsterdamDate(now));
  const next = scheduleFirstAttempt(progress, correct, now);
  const at = now.toISOString();
  db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT (user_id, card_id) DO UPDATE
              SET strength = excluded.strength, due_day = excluded.due_day, updated_at = excluded.updated_at`)
    .run(userId, cardId, next.strength, next.dueDay, at, at);
  return { ...next, eligible };
}
