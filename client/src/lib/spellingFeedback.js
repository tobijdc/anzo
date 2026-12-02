// What the spelling screen says after a graded word. Pure (unit-tested from server/test/spelling-feedback.test.js).
// The round puts a missed first attempt back five cards later only when enough cards remain; otherwise the retry is
// dropped and the word is merely due again tomorrow. The engine's answer is visible in the round's counts: answering a
// card removes it from the queue, and only a kept retry adds it back, so a kept retry is exactly what makes the round one
// prompt longer than it was before the answer.

/**
 * Whether the word just answered comes back later in this round.
 * verdict: the graded attempt ({ correct, firstAttempt }); before/after: the round state before that answer and after
 * it ({ answered, total }, as the server reports them). A wrong retry never comes back: the round holds one attempt.
 */
export function missComesBack(verdict, before, after) {
  if (verdict.correct || !verdict.firstAttempt) return false;
  return Boolean(before && after) && after.total > before.total;
}

/** Whether the finish line may say that the one word was spelled right: the counts decide, never the round size. */
export function singleWordRight(result) {
  return result.answered === 1 && result.correct === 1;
}
