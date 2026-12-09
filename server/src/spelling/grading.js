// gradeSpelling(answer, expected) -> { correct, answer, expected, firstDifference, differences }.
// Both forms are normalised the same way: surrounding whitespace is trimmed, one trailing run of sentence-final marks
// (. ? ! …) is removed, and surrounding whitespace is trimmed again (nullish inputs become empty). Nothing else is
// normalised, so a combining accent mark is not the composed letter. Only equal, nonempty normalised forms pass. Case,
// leading or internal punctuation, internal whitespace and Unicode composition count, with no near misses or implicit
// alternatives. Differences are ascending zero-based code-point positions in the normalised forms, including any extra
// characters at the end of either form. firstDifference is null when the forms are identical.

const FINAL_MARKS = /[.?!…]+$/u;

function normaliseSpelling(text) {
  return String(text ?? '').trim().replace(FINAL_MARKS, '').trim();
}

export function gradeSpelling(answer, expected) {
  const given = normaliseSpelling(answer);
  const want = normaliseSpelling(expected);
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
