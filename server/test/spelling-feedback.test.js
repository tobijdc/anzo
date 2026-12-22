// Spelling feedback (client/src/lib/spellingFeedback.js). There is no client test runner in this repository, so the
// branches the screen renders from are pure functions and are tested here beside the rest of the suite: a missed word is
// promised another appearance only when the round really puts it back, the one-word finish line follows the counts, and the
// correction strip is cut from the spans the server sent (markedSides) instead of comparing the two forms position by
// position.
import { describe, expect, it } from 'vitest';
import { feedbackMode, markedSides, missComesBack, singleWordRight } from '../../client/src/lib/spellingFeedback.js';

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

// The correction strip. The fixtures are the design's table written out by hand as the server sends them (attempt.segments
// with a = answer, b = expected, zero-based and half-open): this file never re-computes an alignment.
const sides = (answer, expected, segments) => {
  const read = markedSides(answer, expected, segments);
  const piece = ({ kind, text }) => `${kind}:${text}`;
  const same = (pieces) => pieces.filter((entry) => entry.kind === 'same').map((entry) => entry.text).join('');
  return {
    ...read,
    answer: read.a.map(piece),
    expected: read.b.map(piece),
    answerText: read.a.map((entry) => entry.text).join(''),
    expectedText: read.b.map((entry) => entry.text).join(''),
    answerGaps: same(read.a),
    expectedGaps: same(read.b),
  };
};

const MARK = (kind, a, b) => ({ kind, a, b });

describe('spelling feedback: the spans of the server, one line each', () => {
  const cases = [
    // answer, expected, segments: the shapes of the design table
    ['aus', 'Haus', [MARK('missing', [0, 0], [0, 1])], ['same:aus'], ['missing:H', 'same:aus']],
    ['Hau', 'Haus', [MARK('missing', [3, 3], [3, 4])], ['same:Hau'], ['same:Hau', 'missing:s']],
    ['Huas', 'Haus', [MARK('swap', [1, 3], [1, 3])], ['same:H', 'swap:ua', 'same:s'], ['same:H', 'swap:au', 'same:s']],
    ['Hauss', 'Haus', [MARK('extra', [4, 5], [4, 4])], ['same:Haus', 'extra:s'], ['same:Haus']],
    ['haus', 'Haus', [MARK('replace', [0, 1], [0, 1])], ['replace:h', 'same:aus'], ['replace:H', 'same:aus']],
    ['Strasse', 'Straße', [MARK('replace', [4, 6], [4, 5])], ['same:Stra', 'replace:ss', 'same:e'], ['same:Stra', 'replace:ß', 'same:e']],
    ['begonen', 'begonnen', [MARK('missing', [5, 5], [5, 6])], ['same:begonen'], ['same:begon', 'missing:n', 'same:en']],
    ['Mütter', 'Mutter', [MARK('replace', [1, 2], [1, 2])], ['same:M', 'replace:ü', 'same:tter'], ['same:M', 'replace:u', 'same:tter']],
  ];

  it.each(cases)('marks %j against %j as one span per side', (answer, expected, segments, onAnswer, onExpected) => {
    const read = sides(answer, expected, segments);
    expect(read.mode).toBe('segments');
    expect(read.answer).toEqual(onAnswer);
    expect(read.expected).toEqual(onExpected);
  });

  it.each(cases)('keeps the gaps of both lines equal and the spans non-empty (%j → %j)', (answer, expected, segments) => {
    const read = sides(answer, expected, segments);
    // the unchanged text between the spans says the same on both lines, and reassembles both forms exactly
    expect(read.answerGaps).toBe(read.expectedGaps);
    expect(read.answerText).toBe(answer);
    expect(read.expectedText).toBe(expected);
    // no empty piece, and two marked pieces never touch (each segment is one block per side)
    const pieces = [...read.a, ...read.b];
    for (const piece of pieces) expect(piece.text).not.toBe('');
    for (const line of [read.a, read.b]) {
      for (let i = 1; i < line.length; i += 1) expect(line[i - 1].kind === 'same' || line[i].kind === 'same').toBe(true);
    }
  });

  it('leaves exactly one mark on each side per segment that has text there', () => {
    // aus → Haus: only the H of the expected form is marked, nothing on the answer line
    const aus = sides('aus', 'Haus', [MARK('missing', [0, 0], [0, 1])]);
    expect(aus.answer).toEqual(['same:aus']);
    expect(aus.expected.filter((piece) => !piece.startsWith('same:'))).toEqual(['missing:H']);
    // Strasse → Straße: the ss on one axis, the ß on the other, and both final e stay free
    const strasse = sides('Strasse', 'Straße', [MARK('replace', [4, 6], [4, 5])]);
    expect(strasse.answerText.endsWith('e')).toBe(true);
    expect(strasse.expectedText.endsWith('e')).toBe(true);
    expect(strasse.answer.at(-1)).toBe('same:e');
    expect(strasse.expected.at(-1)).toBe('same:e');
  });

  it('names the one missing character, and only when it is the only thing that differs', () => {
    expect(sides('aus', 'Haus', [MARK('missing', [0, 0], [0, 1])]).oneMissing).toEqual({ char: 'H', isLetter: true });
    expect(sides('Hau', 'Haus', [MARK('missing', [3, 3], [3, 4])]).oneMissing).toEqual({ char: 's', isLetter: true });
    // a mark that is not a letter is a neutral character, never an invented letter
    expect(sides('EMail', 'E-Mail', [MARK('missing', [1, 1], [1, 2])]).oneMissing).toEqual({ char: '-', isLetter: false });
    // a base letter plus a combining mark stays two codepoints: this gap holds the combining mark alone
    expect(sides('Bar', 'Ba\u0308r', [MARK('missing', [2, 2], [2, 3])]).oneMissing).toEqual({ char: '\u0308', isLetter: false });
    // two segments, or a gap of two, is not the one-letter case
    expect(sides('Hs', 'Haus', [MARK('missing', [1, 1], [1, 2]), MARK('missing', [2, 2], [2, 3])]).oneMissing).toBeNull();
    expect(sides('Hu', 'Haus', [MARK('missing', [2, 2], [2, 4])]).oneMissing).toBeNull();
    // a replacement is not a missing character either
    expect(sides('haus', 'Haus', [MARK('replace', [0, 1], [0, 1])]).oneMissing).toBeNull();
  });

  it('knows the one swapped pair, and only that', () => {
    expect(sides('Huas', 'Haus', [MARK('swap', [1, 3], [1, 3])]).swapped).toBe(true);
    expect(sides('Hauss', 'Haus', [MARK('extra', [4, 5], [4, 4])]).swapped).toBe(false);
    expect(sides('Hus', 'Haus', [MARK('extra', [1, 2], [1, 2]), MARK('missing', [3, 3], [3, 4])]).swapped).toBe(false);
  });

  it('shows more than one island as more than one mark, and keeps the text between them free', () => {
    // Hsau → Haus: the s is extra where it stands and missing at the end; au stays untouched in the middle
    const read = sides('Hsau', 'Haus', [MARK('extra', [1, 2], [1, 1]), MARK('missing', [4, 4], [3, 4])]);
    expect(read.answer).toEqual(['same:H', 'extra:s', 'same:au']);
    expect(read.expected).toEqual(['same:Hau', 'missing:s']);
    expect(read.oneMissing).toBeNull(); // two segments
  });

  it('reads an empty answer, an empty expected form and an internal space', () => {
    expect(sides('', 'Haus', [MARK('missing', [0, 0], [0, 4])]).answer).toEqual([]);
    expect(sides('Haus', '', [MARK('extra', [0, 4], [0, 0])]).expected).toEqual([]);
    // an emoji is one codepoint on both sides, a base letter plus a combining mark is two
    const emoji = sides('😀a', '😀b', [MARK('replace', [1, 2], [1, 2])]);
    expect(emoji.answer).toEqual(['same:😀', 'replace:a']);
    // an internal space (here a hyphen) is a mark of its own, not a word break
    const internal = sides('E Mail', 'E-Mail', [MARK('missing', [1, 1], [1, 2])]);
    expect(internal.answer).toEqual(['same:E Mail']);
    expect(internal.expected).toEqual(['same:E', 'missing:-', 'same:Mail']);
  });

  it('does not invent a neighbour for an empty span, and skips a malformed one', () => {
    // a missing segment whose a span is empty never marks anything on the answer line
    const gap = sides('Hus', 'Haus', [MARK('missing', [1, 1], [1, 2])]);
    expect(gap.answer).toEqual(['same:Hus']);
    expect(gap.expected).toEqual(['same:H', 'missing:a', 'same:us']);
    // a span that is not a pair of integers is ignored, so the two forms stay whole
    const broken = sides('Haus', 'Haus', [{ kind: 'extra', a: [0], b: [0, 0] }]);
    expect(broken.answer).toEqual(['same:Haus']);
    expect(broken.expected).toEqual(['same:Haus']);
  });
});

describe('spelling feedback: what the strip falls back to', () => {
  it('reads server spans when they are there', () => {
    expect(feedbackMode([])).toBe('segments');
    expect(feedbackMode([MARK('missing', [0, 0], [0, 1])])).toBe('segments');
  });

  it('shows the two forms unmarked when the server says there is no precise diagnosis', () => {
    expect(feedbackMode(null)).toBe('plain');
    const read = sides('Hausx', 'Haus', null);
    expect(read.mode).toBe('plain');
    expect(read.answer).toEqual(['same:Hausx']);
    expect(read.expected).toEqual(['same:Haus']);
    expect(read.oneMissing).toBeNull();
    expect(read.swapped).toBe(false);
  });

  it('marks nothing itself when the field is absent (an older server keeps its own marks)', () => {
    expect(feedbackMode(undefined)).toBe('legacy');
    const read = sides('Hausx', 'Haus', undefined);
    expect(read.mode).toBe('legacy');
    expect(read.answer).toEqual([]);
    expect(read.expected).toEqual([]);
    expect(read.oneMissing).toBeNull();
  });

  it('says nothing changed when the server sends no segments at all', () => {
    const read = sides('Haus', 'Haus', []);
    expect(read.mode).toBe('segments');
    expect(read.answer).toEqual(['same:Haus']);
    expect(read.expected).toEqual(['same:Haus']);
    expect(read.oneMissing).toBeNull();
    expect(read.swapped).toBe(false);
  });
});
