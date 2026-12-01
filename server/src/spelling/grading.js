// gradeSpelling(answer, expected) -> { correct, answer, expected, firstDifference, differences }.
// The returned forms are NFC strings with surrounding whitespace trimmed (nullish inputs
// become empty). Only equal, nonempty forms pass. Unlike lesson dictation, case, punctuation
// and internal whitespace count, with no near misses or implicit alternatives.
// Differences are ascending zero-based code-point positions, including any extra characters
// at the end of either form. firstDifference is null when the forms are identical.

function normalizeSpelling(text) {
  return String(text ?? '').normalize('NFC').trim();
}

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
    correct: given.length > 0 && differences.length === 0,
    answer: given,
    expected: want,
    firstDifference: differences[0] ?? null,
    differences,
  };
}
