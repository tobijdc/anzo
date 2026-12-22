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

// The correction strip reads the server's own alignment (attempt.segments) instead of comparing the two forms position
// by position: on the answer line only what was typed too much, wrong or swapped is marked, on the expected line only the
// character that is missing or the span that replaces it. No alignment happens here — the browser never decides which
// character belongs to which; it only cuts the two forms at the spans the server sent. The helper is otherwise pure and
// is tested beside the rest of the suite (server/test/spelling-feedback.test.js), because there is no client test runner.

const codePoints = (text) => [...String(text ?? '')];
const LETTER = /\p{L}/u;

/**
 * How the strip is read: 'segments' when the attempt carries the two-axis spans, 'plain' when it says `segments: null`
 * (no precise diagnosis: the two forms side by side, unmarked) and 'legacy' when the field is absent altogether (an older
 * server, whose `differences` are marked by position as before).
 */
export function feedbackMode(segments) {
  if (Array.isArray(segments)) return 'segments';
  return segments === null ? 'plain' : 'legacy';
}

/**
 * The pieces of both lines of the correction strip: { mode, a, b, oneMissing, swapped }.
 *   answer, expected  the two forms as the server emitted them (graded forms: the answer as stored, the pinned spelling)
 *   segments          attempt.segments exactly as received; never recomputed here
 * a is the line the child typed, b the expected spelling. Each line is an ordered list of { kind, text }: kind 'same' for
 * the unchanged text between the spans, otherwise the kind of the segment that cut it ('extra', 'missing', 'swap',
 * 'replace'). A span that is empty on its own side contributes no piece at all, so an extra character leaves the expected
 * line untouched and a missing one leaves the answer line untouched: no neighbour is borrowed and no placeholder is
 * invented. The 'same' pieces of both lines say the same text.
 * oneMissing is { char, isLetter } for the one shape worth a sentence — exactly one segment, a gap of exactly one
 * character and nothing else (aus → Haus: 'H') — and null otherwise. swapped is true when the only segment is a
 * transposition. Invalid segments (a missing or non-numeric span) are skipped rather than guessed at.
 */
export function markedSides(answer, expected, segments) {
  const mode = feedbackMode(segments);
  const aChars = codePoints(answer);
  const bChars = codePoints(expected);
  if (mode === 'legacy') return { mode, a: [], b: [], oneMissing: null, swapped: false };
  if (mode === 'plain') {
    const a = aChars.length ? [{ kind: 'same', text: aChars.join('') }] : [];
    const b = bChars.length ? [{ kind: 'same', text: bChars.join('') }] : [];
    return { mode, a, b, oneMissing: null, swapped: false };
  }

  const a = [];
  const b = [];
  let aPos = 0;
  let bPos = 0;
  const pushSame = (pieces, chars, from, to) => {
    if (to <= from) return;
    const text = chars.slice(from, to).join('');
    // two unchanged pieces never sit apart: a segment that has no text on this side leaves the run whole
    if (pieces.at(-1)?.kind === 'same') pieces.at(-1).text += text;
    else pieces.push({ kind: 'same', text });
  };
  const usable = segments.filter((segment) => Array.isArray(segment?.a) && Array.isArray(segment?.b)
    && [...segment.a, ...segment.b].every(Number.isInteger));

  for (const segment of usable) {
    // Clamped into the forms and never backwards: a malformed span shortens, it does not invent characters.
    const aFrom = Math.min(Math.max(segment.a[0], aPos), aChars.length);
    const aTo = Math.min(Math.max(segment.a[1], aFrom), aChars.length);
    const bFrom = Math.min(Math.max(segment.b[0], bPos), bChars.length);
    const bTo = Math.min(Math.max(segment.b[1], bFrom), bChars.length);
    pushSame(a, aChars, aPos, aFrom);
    pushSame(b, bChars, bPos, bFrom);
    if (aTo > aFrom) a.push({ kind: segment.kind, text: aChars.slice(aFrom, aTo).join('') });
    if (bTo > bFrom) b.push({ kind: segment.kind, text: bChars.slice(bFrom, bTo).join('') });
    aPos = aTo;
    bPos = bTo;
  }
  pushSame(a, aChars, aPos, aChars.length);
  pushSame(b, bChars, bPos, bChars.length);

  const only = usable.length === 1 ? usable[0] : null;
  const gap = only && only.kind === 'missing' && only.a[0] === only.a[1] && only.b[1] - only.b[0] === 1
    ? bChars[Math.min(Math.max(only.b[0], 0), Math.max(bChars.length - 1, 0))]
    : null;
  const oneMissing = gap ? { char: gap, isLetter: LETTER.test(gap) } : null;
  return { mode, a, b, oneMissing, swapped: Boolean(only && only.kind === 'swap') };
}
