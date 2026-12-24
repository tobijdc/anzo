import { describe, expect, it } from 'vitest';
import { gradeSpelling } from '../src/spelling/grading.js';

describe('strict spelling grading', () => {
  it('passes an exact match and reports no differences', () => {
    expect(gradeSpelling('Heft', 'Heft')).toEqual({
      correct: true,
      answer: 'Heft',
      expected: 'Heft',
      firstDifference: null,
      differences: [],
    });
  });

  it.each(['Straße', 'Äpfel', 'Sonne', 'rot wein'])('passes an identical %j', (word) => {
    expect(gradeSpelling(word, word).correct).toBe(true);
  });

  it.each([
    ['heft', 'Heft', [0]],
    ['HefT', 'Heft', [3]],
    ['Hefd', 'Heft', [3]],
    ['hefd', 'Heft', [0, 3]],
    ['Rad', 'Rat', [2]],
    ['Hef', 'Heft', [3]],
    ['Heftt', 'Heft', [4]],
    ['Strasse', 'Straße', [4, 5, 6]],
    ['Apfel', 'Äpfel', [0]],
    ['Sone', 'Sonne', [3, 4]],
    ['rot  wein', 'rot wein', [4, 5, 6, 7, 8]],
    ['rot\twein', 'rot wein', [3]],
    ['Haus,', 'Haus', [4]], // only . ? ! … are sentence-final marks
    ['haus', 'Haus', [0]], // capitals still count
    ['Hauser', 'Häuser', [1]], // accents still count
    ['E-Mail', 'EMail', [1, 2, 3, 4, 5]], // a mark inside the word still counts
    ['.Haus', 'Haus', [0, 1, 2, 3, 4]], // a mark in front still counts
    ['Haus.', 'HausX', [4]], // positions are on the normalised forms
    ['Haus', 'Haus,', [4]], // a comma is not a sentence-final mark
    ['😀a', '😀b', [1]], // One code point, two UTF-16 units before the difference.
    ['x\u0338a', 'x\u0338b', [2]], // Two code points in one grapheme before the difference.
  ])('rejects %j for %j and reports positions %j', (answer, expected, differences) => {
    expect(gradeSpelling(answer, expected)).toMatchObject({ correct: false, firstDifference: differences[0], differences });
  });

  it.each([
    [' \tÄpfel\t ', ' Äpfel '],
    ['Äpfel', '\tÄpfel\n'],
  ])('trims both %j and %j', (answer, expected) => {
    expect(gradeSpelling(answer, expected)).toMatchObject({ correct: true, answer: 'Äpfel', expected: 'Äpfel' });
  });

  it.each([
    ['Haus.', 'Haus'],
    ['Haus?!', 'Haus'],
    ['Haus …', 'Haus'],
    ['Haus .', 'Haus'],
    ['Haus...', 'Haus'],
    ['  Haus.  ', 'Haus'],
    ['Haus', 'Haus.'],
    ['Haus.', 'Haus!'],
    ['Straße.', 'Straße'],
  ])('ignores a trailing run of sentence-final marks: %j for %j', (answer, expected) => {
    expect(gradeSpelling(answer, expected)).toMatchObject({
      correct: true,
      answer: expected.replace(/[.?!…]+$/u, '').trim(),
      expected: expected.replace(/[.?!…]+$/u, '').trim(),
      firstDifference: null,
      differences: [],
    });
  });

  it.each([
    ['.', 'Haus'],
    ['...', 'Haus'],
    [' ?! ', 'Haus'],
    ['…', 'Haus'],
  ])('rejects %j for %j when nothing is left after the marks', (answer, expected) => {
    expect(gradeSpelling(answer, expected)).toMatchObject({
      correct: false,
      answer: '',
      expected: 'Haus',
      firstDifference: 0,
      differences: [0, 1, 2, 3],
    });
  });

  it.each([
    [' Ba\u0308r ', 'Bär'], // answer: combining diaeresis; expected: the composed letter
    ['Bär', ' Ba\u0308r '], // the other way round: neither side is normalised
  ])('rejects the combining-accent form %j for %j', (answer, expected) => {
    expect(gradeSpelling(answer, expected)).toMatchObject({
      correct: false,
      answer: answer.trim(),
      expected: expected.trim(),
      firstDifference: 1,
      differences: [1, 2, 3],
    });
  });

  it.each(['’', '‘', 'ʼ', '`', '´'])('treats the apostrophe %j as a straight one on either side', (mark) => {
    const same = { correct: true, answer: "geht's", expected: "geht's", firstDifference: null, differences: [] };
    expect(gradeSpelling(`geht${mark}s`, "geht's")).toEqual(same);
    expect(gradeSpelling("geht's", `geht${mark}s`)).toEqual(same);
  });

  it('marks only the real mistake beside a curly apostrophe, and still counts a missing apostrophe', () => {
    expect(gradeSpelling('geht’z', "geht's")).toMatchObject({ correct: false, differences: [5] });
    expect(gradeSpelling('gehts', "geht's")).toMatchObject({ correct: false, firstDifference: 4 });
  });

  it('returns both trimmed forms even for a wrong answer', () => {
    expect(gradeSpelling('  hefd ', ' Äpfel ')).toMatchObject({ correct: false, answer: 'hefd', expected: 'Äpfel' });
  });

  it.each(['', ' ', '\t\n ', null])('rejects a blank answer %j', (answer) => {
    expect(gradeSpelling(answer, 'Heft')).toMatchObject({ correct: false, answer: '' });
  });

  it.each([['', ''], ['Heft', ''], ['Heft', '  ']])('rejects %j for an empty expected form %j', (answer, expected) => {
    expect(gradeSpelling(answer, expected)).toMatchObject({ correct: false, expected: '' });
  });
});
