// gradeSpelling(answer, expected) -> { correct, answer, expected, firstDifference, differences }.
// Both forms are normalised the same way: surrounding whitespace is trimmed, one trailing run of sentence-final marks
// (. ? ! …) is removed, surrounding whitespace is trimmed again (nullish inputs become empty), and every kind of
// apostrophe becomes ' (the set course grading uses), so a phone's curly one is never a difference. Nothing else is
// normalised, so a combining accent mark is not the composed letter. Only equal, nonempty normalised forms pass. Case,
// leading or internal punctuation, internal whitespace and Unicode composition count, with no near misses or implicit
// alternatives. Differences are ascending zero-based code-point positions in the normalised forms, including any extra
// characters at the end of either form. firstDifference is null when the forms are identical.
//
// spellingSegments(normalisedAnswer, normalisedExpected) -> [{ kind, a: [start, end], b: [start, end] }] | null is the
// explanation after the verdict, never an answer preview and never a grading rule: the strict result above stays exactly
// as it is. It aligns the two already-normalised forms with Optimal String Alignment (Levenshtein plus one adjacent
// transposition) and a traceback, so Huas/Haus is one swap instead of two replacements. Each span is zero-based,
// half-open and a code-point position in the form that was passed in (never a UTF-16 unit); a is the answer, b the
// expected form. Adjacent non-matches are bundled into one segment, a match between them keeps two segments apart, and
// the segments ascend without overlapping. kind is 'missing' when the a span is empty, 'extra' when the b span is empty,
// 'swap' only for exactly one transposition, and 'replace' otherwise (also for two spans of different length). null is
// the resource fallback: the diagnosis is skipped rather than allocating an oversized matrix.

import { APOSTROPHES } from '../content/grading.js';

const FINAL_MARKS = /[.?!…]+$/u;

function normaliseSpelling(text) {
  return String(text ?? '').trim().replace(FINAL_MARKS, '').trim().replace(APOSTROPHES, "'");
}

const codePoints = (text) => [...String(text ?? '')];

export function gradeSpelling(answer, expected) {
  const given = normaliseSpelling(answer);
  const want = normaliseSpelling(expected);
  const givenChars = codePoints(given);
  const wantChars = codePoints(want);
  const differences = [];
  const longest = Math.max(givenChars.length, wantChars.length);
  for (let i = 0; i < longest; i += 1) {
    if (givenChars[i] !== wantChars[i]) differences.push(i);
  }
  return {
    correct: given.length > 0 && differences.length === 0,
    answer: given,
    expected: want,
    firstDifference: differences[0] ?? null,
    differences,
  };
}

// The cells of the (m+1)×(n+1) matrix above which no alignment is attempted: 128×128 is far beyond any bank word
// (the API accepts 5000 UTF-16 units, so this is a diagnosis budget, not a limit on the answer).
const SEGMENT_CELLS = 16384;

// The operations in the tie-breaking order of the design: the first one that minimises the cost tuple wins.
const EQUAL = 0;
const SWAP = 1;
const REPLACE = 2;
const EXTRA = 3;
const MISSING = 4;
const STEPS = [[1, 1], [2, 2], [1, 1], [1, 0], [0, 1]]; // [steps in a, steps in b] per operation

/**
 * Whether this operation may start at (i, j), with both forms fully inside their bounds. equal and replace need a
 * character on each side, swap a further one on each side (a real neighbouring pair, not the same character twice),
 * extra a character left in a and missing one left in b.
 */
function fits(answer, expected, op, i, j) {
  const m = answer.length;
  const n = expected.length;
  if (op === EXTRA) return i < m;
  if (op === MISSING) return j < n;
  if (i >= m || j >= n) return false;
  if (op === EQUAL) return answer[i] === expected[j];
  if (op === REPLACE) return answer[i] !== expected[j];
  return i + 1 < m && j + 1 < n && answer[i] !== answer[i + 1]
    && answer[i] === expected[j + 1] && answer[i + 1] === expected[j];
}

/**
 * The alignment of two already-normalised forms as [{ kind, a: [start, end], b: [start, end] }] on code points, or null
 * when the matrix would exceed the budget. The suffix DP carries (cost, error islands, single inserts/deletes) per cell
 * and per p (p = 1 when the previous operation was a mismatch), and each cell keeps its first minimising operation, so
 * the traceback is deterministic.
 */
export function spellingSegments(normalisedAnswer, normalisedExpected) {
  const answer = codePoints(normalisedAnswer);
  const expected = codePoints(normalisedExpected);
  const m = answer.length;
  const n = expected.length;
  // Identical forms and a one-sided empty form are answered without a matrix: nothing, one gap, one extra block.
  if (m === n && answer.every((character, i) => character === expected[i])) return [];
  if (m === 0) return [{ kind: 'missing', a: [0, 0], b: [0, n] }];
  if (n === 0) return [{ kind: 'extra', a: [0, m], b: [0, 0] }];
  if ((m + 1) * (n + 1) > SEGMENT_CELLS) return null;

  const width = n + 1;
  const states = (m + 1) * width * 2;
  const cost = new Int32Array(states); // minimal edit cost: a match 0, every other operation 1
  const islands = new Int32Array(states); // runs of mismatches, so an equal alternative is never paid for with more marks
  const single = new Int32Array(states); // inserts and deletes, so an equal-cost replacement is preferred over a gap
  const choice = new Int32Array(states).fill(-1);
  const stateAt = (i, j, p) => ((i * width) + j) * 2 + p;

  for (let i = m; i >= 0; i -= 1) {
    for (let j = n; j >= 0; j -= 1) {
      if (i === m && j === n) continue; // both forms consumed: zero cost, no operation
      for (let p = 0; p < 2; p += 1) {
        let picked = -1;
        let pickedCost = 0;
        let pickedIslands = 0;
        let pickedSingle = 0;
        for (let op = EQUAL; op <= MISSING; op += 1) {
          if (!fits(answer, expected, op, i, j)) continue;
          const [stepA, stepB] = STEPS[op];
          const mismatch = op === EQUAL ? 0 : 1;
          const next = stateAt(i + stepA, j + stepB, mismatch);
          const nextCost = cost[next] + mismatch;
          const nextIslands = islands[next] + (mismatch === 1 && p === 0 ? 1 : 0);
          const nextSingle = single[next] + (op === EXTRA || op === MISSING ? 1 : 0);
          const better = picked === -1 || nextCost < pickedCost
            || (nextCost === pickedCost && (nextIslands < pickedIslands
              || (nextIslands === pickedIslands && nextSingle < pickedSingle)));
          if (better) {
            picked = op;
            pickedCost = nextCost;
            pickedIslands = nextIslands;
            pickedSingle = nextSingle;
          }
        }
        const at = stateAt(i, j, p);
        cost[at] = pickedCost;
        islands[at] = pickedIslands;
        single[at] = pickedSingle;
        choice[at] = picked;
      }
    }
  }

  // Bundling: every maximal run of operations without a match becomes one segment, spanning both axes.
  const segments = [];
  let open = null;
  let i = 0;
  let j = 0;
  let p = 0;
  while (i < m || j < n) {
    const op = choice[stateAt(i, j, p)];
    if (op < 0) return null; // unreachable: every cell short of the end has an operation
    const [stepA, stepB] = STEPS[op];
    if (op === EQUAL) {
      open = null;
    } else {
      if (!open) {
        open = { steps: 0, swaps: 0, a0: i, b0: j, a1: i + stepA, b1: j + stepB };
        segments.push(open);
      } else {
        open.a1 = i + stepA;
        open.b1 = j + stepB;
      }
      open.steps += 1;
      if (op === SWAP) open.swaps += 1;
    }
    i += stepA;
    j += stepB;
    p = op === EQUAL ? 0 : 1;
  }

  return segments.map(({ steps, swaps, a0, b0, a1, b1 }) => ({
    kind: steps === 1 && swaps === 1 ? 'swap' : a1 === a0 ? 'missing' : b1 === b0 ? 'extra' : 'replace',
    a: [a0, a1],
    b: [b0, b1],
  }));
}
