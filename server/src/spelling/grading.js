// Strict spelling grading for the spelling mode (a word heard and typed back). Pure functions, no I/O.
// This is deliberately separate from ../content/grading.js: the dictation grader there is forgiving (it lowercases,
// ignores a final mark and accepts a one-letter slip), while a spelling answer passes only when it is the same word.
//
// gradeSpelling(answer, expected) -> {
//   correct,         // true only when both forms are non-empty and identical after NFC normalisation and trimming
//   answer,          // the learner's form: NFC-normalised, surrounding whitespace trimmed, otherwise as typed
//   expected,        // the expected form: the same normalisation
//   tooLong,         // the answer is longer than SPELLING_MAX_CHARS: never compared, always incorrect
//   firstDifference, // code-point index of the first difference, or null when identical or not compared
//   differences,     // every code-point index where the forms differ, ascending; an index past the shorter form's
//                    // end is a difference too (expected[i] / answer[i] then being undefined); empty when not compared
// }
//
// Rules:
// - Both sides are NFC-normalised, so an NFD "A + combining diaeresis" equals a precomposed "Ä".
// - Only surrounding whitespace is trimmed. Internal whitespace stays significant: "rot  wein" is not "rot wein".
// - Comparison is case-sensitive and exact: capitals, umlauts, ß, doubled letters and punctuation all count.
// - No edit-distance tolerance, no near misses and no implicit alternatives ("Strasse" never passes for "Straße";
//   an accepted alternative would have to be authored explicitly and checked by the caller).
// - An empty or whitespace-only answer is always incorrect.
// - The answer is capped at SPELLING_MAX_CHARS Unicode code points after normalisation, so a pasted paragraph is not
//   compared character by character. An over-long answer is incorrect (tooLong: true) whatever it contains.
// - An empty or whitespace-only expected form matches nothing.

/** Longest answer compared, in Unicode code points. A dictated word or short phrase fits easily. */
export const SPELLING_MAX_CHARS = 100;

/** NFC, surrounding whitespace trimmed; the only normalisation a spelling answer gets. */
export function normalizeSpelling(text) {
  return String(text ?? '').normalize('NFC').trim();
}

/**
 * Grade one spelling answer against the expected word. See the file header for the result shape and the rules.
 */
export function gradeSpelling(answer, expected) {
  const given = normalizeSpelling(answer);
  const want = normalizeSpelling(expected);
  const tooLong = [...given].length > SPELLING_MAX_CHARS;
  const givenChars = [...given];
  const wantChars = [...want];
  const differences = [];
  if (!tooLong) {
    const longest = Math.max(givenChars.length, wantChars.length);
    for (let i = 0; i < longest; i += 1) {
      if (givenChars[i] !== wantChars[i]) differences.push(i);
    }
  }
  return {
    correct: !tooLong && given.length > 0 && want.length > 0 && differences.length === 0,
    answer: given,
    expected: want,
    tooLong,
    firstDifference: tooLong ? null : differences[0] ?? null,
    differences,
  };
}
