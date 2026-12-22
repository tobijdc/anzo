// The two-axis diagnosis of a wrong spelling answer: spellingSegments() aligns the already-normalised answer and
// expected form with Optimal String Alignment (Levenshtein plus one adjacent transposition) and reports the mismatching
// spans of both sides. The grading itself is not part of this file: gradeSpelling() keeps its position-by-position
// differences, and every case below is written as answer → expected.
import { describe, expect, it } from 'vitest';
import { gradeSpelling, spellingSegments } from '../src/spelling/grading.js';

/** The segments of a raw pair, after the one normalisation the API applies before it aligns: graded.answer/expected. */
const segmentsOf = (answer, expected) => {
  const graded = gradeSpelling(answer, expected);
  return spellingSegments(graded.answer, graded.expected);
};

/** An independent OSA distance without a traceback, for the minimality property on small words. */
function osaDistance(a, b) {
  const memo = new Map();
  const go = (i, j) => {
    if (i === a.length) return b.length - j;
    if (j === b.length) return a.length - i;
    const key = i * (b.length + 1) + j;
    if (memo.has(key)) return memo.get(key);
    let best = Math.min((a[i] === b[j] ? 0 : 1) + go(i + 1, j + 1), 1 + go(i + 1, j), 1 + go(i, j + 1));
    if (i + 1 < a.length && j + 1 < b.length && a[i] === b[j + 1] && a[i + 1] === b[j]) {
      best = Math.min(best, 1 + go(i + 2, j + 2));
    }
    memo.set(key, best);
    return best;
  };
  return go(0, 0);
}

describe('spelling segments', () => {
  it('reports nothing for an identical pair', () => {
    expect(segmentsOf('Haus', 'Haus')).toEqual([]);
  });

  it.each([
    // answer → expected, distance, segments: the table of the design, one row per shape of difference
    ['Hsau', 'Haus', 2, [
      { kind: 'extra', a: [1, 2], b: [1, 1] }, // the s of H s au
      { kind: 'missing', a: [4, 4], b: [3, 4] }, // the s at the end of Hau s
    ]],
    ['Huas', 'Haus', 1, [{ kind: 'swap', a: [1, 3], b: [1, 3] }]], // H ua s / H au s: one transposition
    ['Hau', 'Haus', 1, [{ kind: 'missing', a: [3, 3], b: [3, 4] }]], // the missing s, not the H
    ['aus', 'Haus', 1, [{ kind: 'missing', a: [0, 0], b: [0, 1] }]], // the H at the start of H aus
    ['Hauss', 'Haus', 1, [{ kind: 'extra', a: [4, 5], b: [4, 4] }]],
    ['haus', 'Haus', 1, [{ kind: 'replace', a: [0, 1], b: [0, 1] }]],
    ['Strasse', 'Straße', 2, [{ kind: 'replace', a: [4, 6], b: [4, 5] }]], // ss → ß with the e left alone
    ['Straße', 'Strasse', 2, [{ kind: 'replace', a: [4, 5], b: [4, 6] }]], // the other way round: ß → ss
    ['begonen', 'begonnen', 1, [{ kind: 'missing', a: [5, 5], b: [5, 6] }]], // the second n; en stays free
    ['Mütter', 'Mutter', 1, [{ kind: 'replace', a: [1, 2], b: [1, 2] }]],
    ['Mutter', 'Mütter', 1, [{ kind: 'replace', a: [1, 2], b: [1, 2] }]],
  ])('aligns %j with %j at distance %i as %j', (answer, expected, distance, segments) => {
    expect(segmentsOf(answer, expected)).toEqual(segments);
    // the distance of the design table is the cost of the same answer against the expected spelling
    expect(osaDistance([...answer], [...expected])).toBe(distance);
  });

  it('keeps two error islands apart and bundles the characters inside one', () => {
    // 'Katze' → 'Kaze': the t is extra, the z is a replacement, and the a/e stay matched
    expect(segmentsOf('Kaze', 'Katze')).toEqual([{ kind: 'missing', a: [2, 2], b: [2, 3] }]);
    expect(segmentsOf('Katzee', 'Katze')).toEqual([{ kind: 'extra', a: [5, 6], b: [5, 5] }]);
    // two islands with a match in between are never merged into one span
    expect(segmentsOf('Kotze', 'Katze')).toEqual([{ kind: 'replace', a: [1, 2], b: [1, 2] }]);
    expect(segmentsOf('Kxazye', 'Katze')).toEqual([
      { kind: 'replace', a: [1, 3], b: [1, 3] },
      { kind: 'extra', a: [4, 5], b: [4, 4] },
    ]);
    // two adjacent operations are one block: a replacement followed by an extra character
    expect(segmentsOf('Hauqx', 'Haus')).toEqual([{ kind: 'replace', a: [3, 5], b: [3, 4] }]);
    // Hqux → Haus: two replacements with a match in between stay two blocks
    expect(segmentsOf('Hqux', 'Haus')).toEqual([
      { kind: 'replace', a: [1, 2], b: [1, 2] },
      { kind: 'replace', a: [3, 4], b: [3, 4] },
    ]);
  });

  it('handles an empty side without a matrix', () => {
    expect(segmentsOf('', 'Haus')).toEqual([{ kind: 'missing', a: [0, 0], b: [0, 4] }]);
    expect(segmentsOf('Haus', '')).toEqual([{ kind: 'extra', a: [0, 4], b: [0, 0] }]);
    expect(spellingSegments('', '')).toEqual([]); // nothing to compare: no segment at all
    // a blank answer against a word is one missing block, not four separate marks
    expect(segmentsOf('   ', 'Haus')).toEqual([{ kind: 'missing', a: [0, 0], b: [0, 4] }]);
  });

  it('counts code points, not UTF-16 units', () => {
    // '😀a' vs '😀b': the emoji is one code point, so the difference is at index 1
    expect(segmentsOf('😀a', '😀b')).toEqual([{ kind: 'replace', a: [1, 2], b: [1, 2] }]);
    expect(segmentsOf('😀😀', '😀a😀')).toEqual([{ kind: 'missing', a: [1, 1], b: [1, 2] }]);
    expect(segmentsOf('😀a', 'a😀')).toEqual([{ kind: 'swap', a: [0, 2], b: [0, 2] }]);
    // the legacy positions stay UTF-16-independent too, and count every letter they see differently
    expect(gradeSpelling('😀a', '😀b').differences).toEqual([1]);
  });

  it('keeps a combining accent and the composed letter apart', () => {
    // 'Ba\u0308r' is B + a + U+0308 + r, 'Bär' is B + ä + r: no Unicode normalisation anywhere
    expect(segmentsOf('Ba\u0308r', 'Bär')).toEqual([{ kind: 'replace', a: [1, 3], b: [1, 2] }]);
    expect(segmentsOf('Bär', 'Ba\u0308r')).toEqual([{ kind: 'replace', a: [1, 2], b: [1, 3] }]);
    expect(segmentsOf('Bär.', 'Bär')).toEqual([]);
  });

  it('aligns the normalised forms, so a trailing run of sentence-final marks leaves no segment', () => {
    expect(segmentsOf('Haus.', 'Haus')).toEqual([]);
    expect(segmentsOf('Haus?!', 'Haus')).toEqual([]);
    expect(segmentsOf('  Haus … ', 'Haus!')).toEqual([]);
    expect(gradeSpelling('Haus.', 'Haus')).toMatchObject({ correct: true, differences: [] });
    // an internal mark is still a difference of its own
    expect(segmentsOf('Haus,', 'Haus')).toEqual([{ kind: 'extra', a: [4, 5], b: [4, 4] }]);
  });

  it('treats an internal space as a character of its own', () => {
    expect(segmentsOf('rot wein', 'rotwein')).toEqual([{ kind: 'extra', a: [3, 4], b: [3, 3] }]);
    expect(segmentsOf('rotwein', 'rot wein')).toEqual([{ kind: 'missing', a: [3, 3], b: [3, 4] }]);
    expect(segmentsOf('rot  wein', 'rot wein')).toEqual([{ kind: 'extra', a: [4, 5], b: [4, 4] }]);
  });

  it('falls back to null above the matrix budget, and still aligns the largest form below it', () => {
    expect(spellingSegments('a'.repeat(127), 'a'.repeat(126) + 'b')).toEqual([{ kind: 'replace', a: [126, 127], b: [126, 127] }]);
    expect(spellingSegments('a'.repeat(128), 'a'.repeat(127) + 'b')).toBeNull();
    // an identical or one-sided long form needs no matrix and still answers
    expect(spellingSegments('a'.repeat(5000), 'a'.repeat(5000))).toEqual([]);
    expect(spellingSegments('', 'a'.repeat(5000))).toEqual([{ kind: 'missing', a: [0, 0], b: [0, 5000] }]);
  });

  it('is deterministic', () => {
    for (const [answer, expected] of [['Hsau', 'Haus'], ['Strasse', 'Straße'], ['Kxazye', 'Katze'], ['begonen', 'begonnen']]) {
      const first = segmentsOf(answer, expected);
      for (let i = 0; i < 5; i += 1) expect(segmentsOf(answer, expected)).toEqual(first);
    }
  });
});

describe('spelling segments, properties on small words', () => {
  // every word up to three letters over two letters (plus the empty word): enough shapes for bundles, swaps and gaps
  const words = [''];
  for (let length = 1; length <= 3; length += 1) {
    for (const prefix of words.filter((word) => word.length === length - 1)) {
      words.push(`${prefix}a`, `${prefix}b`);
    }
  }
  const pairs = words.flatMap((answer) => words.map((expected) => [answer, expected]
    .map((word) => [...word])));

  it('covers a useful number of pairs', () => {
    expect(pairs.length).toBe(225);
  });

  it.each(pairs.map(([answer, expected]) => [answer.join('') || '∅', expected.join('') || '∅', answer, expected]))(
    'is a valid, minimal alignment of %j with %j',
    (_answer, _expected, answer, expected) => {
      const segments = spellingSegments(answer.join(''), expected.join(''));
      expect(Array.isArray(segments)).toBe(true);

      // ascending, half-open and never overlapping
      let previousA = 0;
      let previousB = 0;
      for (const segment of segments) {
        expect(Object.keys(segment).sort()).toEqual(['a', 'b', 'kind']);
        expect(['extra', 'missing', 'replace', 'swap']).toContain(segment.kind);
        const [a0, a1] = segment.a;
        const [b0, b1] = segment.b;
        expect(a1).toBeGreaterThanOrEqual(a0);
        expect(b1).toBeGreaterThanOrEqual(b0);
        expect(a1 + b1 - a0 - b0).toBeGreaterThan(0); // no segment marks nothing on both sides
        expect(a0).toBeGreaterThanOrEqual(previousA);
        expect(b0).toBeGreaterThanOrEqual(previousB);
        if (segment.kind === 'missing') expect(a0).toBe(a1);
        if (segment.kind === 'extra') expect(b0).toBe(b1);
        previousA = a1;
        previousB = b1;
      }
      // the unchanged gaps between the segments are equal on both axes: 2 and 2 code points of each side
      let cursorA = 0;
      let cursorB = 0;
      for (const segment of [...segments, { a: [answer.length, answer.length], b: [expected.length, expected.length] }]) {
        expect(answer.slice(cursorA, segment.a[0])).toEqual(expected.slice(cursorB, segment.b[0]));
        cursorA = segment.a[1];
        cursorB = segment.b[1];
      }
      // inserting the expected slices at the b spans of the answer reproduces the expected form (and the other way round)
      const rebuiltExpected = [];
      const rebuiltAnswer = [];
      cursorA = 0;
      cursorB = 0;
      for (const segment of segments) {
        rebuiltExpected.push(...answer.slice(cursorA, segment.a[0]), ...expected.slice(segment.b[0], segment.b[1]));
        rebuiltAnswer.push(...expected.slice(cursorB, segment.b[0]), ...answer.slice(segment.a[0], segment.a[1]));
        cursorA = segment.a[1];
        cursorB = segment.b[1];
      }
      rebuiltExpected.push(...answer.slice(cursorA));
      rebuiltAnswer.push(...expected.slice(cursorB));
      expect(rebuiltExpected).toEqual(expected);
      expect(rebuiltAnswer).toEqual(answer);

      // minimal: the slices together cost exactly the independent OSA distance of the two whole forms
      const sliceCost = segments
        .reduce((sum, segment) => sum + osaDistance(answer.slice(...segment.a), expected.slice(...segment.b)), 0);
      expect(sliceCost).toBe(osaDistance(answer, expected));

      // deterministic
      expect(spellingSegments(answer.join(''), expected.join(''))).toEqual(segments);
    },
  );
});
