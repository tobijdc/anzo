// Pure spelling-round composition and replay. The database side is runs.js; this file has no I/O.
// A round targets 10 cards; due reviews come first (oldest due day, then card id), new words fill the
// remaining room up to 3 and never beyond a third of the selected cards, with a hard 12-card ceiling.
// When the only way to reach the 6-card floor is another new word, that floor wins: a round is never
// padded with reviews that are not due, and a bank with fewer than 6 playable cards still starts.

export const ROUND_SIZE = 10;
export const ROUND_MIN = 6;
export const ROUND_MAX = 12;
export const NEW_MAX = 3;
export const RETRY_GAP = 5;

const cardIdOf = (entry) => entry.cardId ?? entry.card_id;
const dueDayOf = (entry) => entry.dueDay ?? entry.due_day;

/**
 * Select a round from `due` reviews and `fresh` (never-seen) cards: { cards, reviewCount, newCount }.
 * Each input entry stays as given; review entries need a card id and due day, fresh entries a card id.
 */
export function selectRound({ due = [], fresh = [] } = {}) {
  const reviews = [...due]
    .sort((a, b) => dueDayOf(a).localeCompare(dueDayOf(b)) || cardIdOf(a).localeCompare(cardIdOf(b)))
    .slice(0, ROUND_MAX);
  const freshCards = [...fresh].sort((a, b) => cardIdOf(a).localeCompare(cardIdOf(b)));

  const room = Math.max(0, ROUND_SIZE - reviews.length);
  let newCount = Math.min(NEW_MAX, freshCards.length, room);

  // At most a third of the selected cards may be new. Solve for the largest count that satisfies it.
  while (newCount > 0 && newCount * 3 > reviews.length + newCount) newCount -= 1;

  // The 6-card floor is best effort: it may need new words beyond the third, never beyond NEW_MAX.
  if (reviews.length + newCount < ROUND_MIN) newCount = Math.min(NEW_MAX, freshCards.length, room);

  const newCards = freshCards.slice(0, newCount);
  return { cards: [...reviews, ...newCards], reviewCount: reviews.length, newCount: newCards.length };
}

function normalizeAttempt(attempt) {
  const firstAttempt = attempt.firstAttempt ?? attempt.first_attempt;
  const correct = attempt.correct;
  return {
    cardId: attempt.cardId ?? attempt.card_id,
    firstAttempt: firstAttempt === 1 || firstAttempt === true,
    correct: correct === 1 || correct === true,
  };
}

/**
 * The cards left in a run, in presentation order, from its pinned base order and its stored attempts
 * (oldest first). A missed first attempt is put back after RETRY_GAP intervening cards; a later attempt
 * simply leaves the round. Near the very end a retry is appended because the round has no more cards.
 */
export function roundQueue(baseCardIds, attempts = []) {
  const queue = [...baseCardIds];
  for (const raw of attempts) {
    const attempt = normalizeAttempt(raw);
    const index = queue.indexOf(attempt.cardId);
    if (index === -1) continue;
    queue.splice(index, 1);
    if (attempt.firstAttempt && !attempt.correct) {
      queue.splice(Math.min(RETRY_GAP, queue.length), 0, attempt.cardId);
    }
  }
  return queue;
}

/** The card the round is waiting for, or null when every card has been answered. */
export function nextCard(queue) {
  return queue[0] ?? null;
}
