// Spelling feedback (client/src/lib/spellingFeedback.js). There is no client test runner in this repository, so the
// branches the screen renders from are pure functions and are tested here beside the rest of the suite: a missed word is
// promised another appearance only when the round really puts it back, and the one-word finish line follows the counts.
import { describe, expect, it } from 'vitest';
import { missComesBack, singleWordRight } from '../../client/src/lib/spellingFeedback.js';

describe('spelling feedback: does the missed word come back?', () => {
  const wrong = { correct: false, firstAttempt: true };

  it('a first miss whose retry went back into the round comes back', () => {
    // The retry is put back five cards later: the round grew by the prompt that was answered.
    expect(missComesBack(wrong, { answered: 2, total: 10 }, { answered: 3, total: 11 })).toBe(true);
  });

  it('a first miss the engine dropped is not promised a return', () => {
    // Too few cards remained for the gap: the queue only lost the answered card.
    expect(missComesBack(wrong, { answered: 6, total: 7 }, { answered: 7, total: 7 })).toBe(false);
    // The last card of a one-word round is the plainest case.
    expect(missComesBack(wrong, { answered: 0, total: 1 }, { answered: 1, total: 1 })).toBe(false);
  });

  it('a correct answer and a wrong retry promise nothing', () => {
    expect(missComesBack({ correct: true, firstAttempt: true }, { answered: 2, total: 10 }, { answered: 3, total: 10 })).toBe(false);
    // The round holds one retry: a wrong retry leaves the round like any other answer.
    expect(missComesBack({ correct: false, firstAttempt: false }, { answered: 8, total: 10 }, { answered: 9, total: 9 })).toBe(false);
  });

  it('says nothing without both round states', () => {
    expect(missComesBack(wrong, null, { answered: 3, total: 11 })).toBe(false);
    expect(missComesBack(wrong, { answered: 2, total: 10 }, null)).toBe(false);
    expect(missComesBack({}, { answered: 2, total: 10 }, { answered: 3, total: 11 })).toBe(false);
  });
});

describe('spelling feedback: the finish line', () => {
  it('may say the one word was spelled right only when it was', () => {
    expect(singleWordRight({ answered: 1, correct: 1 })).toBe(true);
    expect(singleWordRight({ answered: 1, correct: 0 })).toBe(false);
  });

  it('never claims a round of several words was one right word', () => {
    expect(singleWordRight({ answered: 2, correct: 2 })).toBe(false);
    expect(singleWordRight({ answered: 3, correct: 3 })).toBe(false);
    expect(singleWordRight({ answered: 0, correct: 0 })).toBe(false);
  });
});
