// Strict spelling grading for the spelling mode (a word heard and typed back). Pure functions, no I/O.
// This is deliberately separate from ../content/grading.js: the dictation grader there is forgiving (it lowercases,
// ignores a final mark and accepts a one-letter slip), while a spelling answer passes only when it is the same word.
//
// gradeSpelling(answer, expected) -> {
//   correct,         // true only when both forms are non-empty and identical after NFC normalisation and trimming
//   answer,          // the learner's form: NFC-normalised, surrounding whitespace trimmed, otherwise as typed
//   expected,        // the expected form: the same normalisation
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
// - An empty or whitespace-only expected form matches nothing.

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
  const givenChars = [...given];
  const wantChars = [...want];
  const differences = [];
  const longest = Math.max(givenChars.length, wantChars.length);
  for (let i = 0; i < longest; i += 1) {
    if (givenChars[i] !== wantChars[i]) differences.push(i);
  }
  return {
    correct: given.length > 0 && want.length > 0 && differences.length === 0,
    answer: given,
    expected: want,
    firstDifference: differences[0] ?? null,
    differences,
  };
}
