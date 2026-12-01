// Spelling mode: strict dictation grading, separate from the forgiving lesson dictation (content/grading.js).
import { describe, expect, it } from 'vitest';
import { gradeSpelling, normalizeSpelling, SPELLING_MAX_CHARS } from '../src/spelling/grading.js';

const grade = (answer, expected) => gradeSpelling(answer, expected);

describe('spelling grading: exact word only', () => {
  it('the same word passes and points at no difference', () => {
    expect(grade('Heft', 'Heft')).toEqual({
      correct: true,
      answer: 'Heft',
      expected: 'Heft',
      tooLong: false,
      firstDifference: null,
      differences: [],
    });
  });

  it('is case-sensitive: a capital, a lower-case letter and a stray capital all count', () => {
    expect(grade('Heft', 'Heft').correct).toBe(true);
    expect(grade('heft', 'Heft').correct).toBe(false);
    expect(grade('HefT', 'Heft').correct).toBe(false);
    expect(grade('heft', 'Heft')).toMatchObject({ firstDifference: 0, differences: [0] });
  });

  it('keeps umlauts, ß, doubled letters and punctuation exactly', () => {
    expect(grade('Straße', 'Straße').correct).toBe(true);
    expect(grade('Strasse', 'Straße').correct).toBe(false);
    expect(grade('Äpfel', 'Äpfel').correct).toBe(true);
    expect(grade('Apfel', 'Äpfel').correct).toBe(false);
    expect(grade('Sonne', 'Sonne').correct).toBe(true);
    expect(grade('Sone', 'Sonne').correct).toBe(false);
    expect(grade('Straße.', 'Straße').correct).toBe(false);
  });

  it('different words that differ by one letter are still different words', () => {
    expect(grade('Rad', 'Rat').correct).toBe(false);
    expect(grade('Hefd', 'Heft').correct).toBe(false);
  });

  it('has no edit-distance or near-miss tolerance and no implicit alternatives', () => {
    expect(grade('Hefd', 'Heft')).toMatchObject({ correct: false, firstDifference: 3, differences: [3] });
    expect(grade('Apfel', 'Äpfel')).toMatchObject({ correct: false, differences: [0] });
    expect(grade('Hef', 'Heft').correct).toBe(false);
    expect(grade('Heftt', 'Heft').correct).toBe(false);
  });
});

describe('spelling grading: normalisation and whitespace', () => {
  it('an NFD answer matches an NFC expected word (and the other way round)', () => {
    const nfd = 'A\u0308pfel'; // A + combining diaeresis, as some keyboards and copy-paste produce
    const nfc = 'Äpfel';
    expect(nfd).not.toBe(nfc);
    expect(normalizeSpelling(nfd)).toBe(nfc);
    expect(grade(nfd, nfc)).toMatchObject({ correct: true, answer: nfc, expected: nfc });
    expect(grade(nfc, nfd)).toMatchObject({ correct: true, answer: nfc, expected: nfc });
    expect(grade('Stra\u00dfe', 'Straße').correct).toBe(true);
  });

  it('trims surrounding spaces and tabs only', () => {
    expect(grade('  Heft', 'Heft')).toMatchObject({ correct: true, answer: 'Heft' });
    expect(grade('\tHeft\t', 'Heft')).toMatchObject({ correct: true, answer: 'Heft' });
    expect(grade(' \t Heft \t ', ' Heft ')).toMatchObject({ correct: true });
  });

  it('leaves internal whitespace significant', () => {
    expect(grade('rot wein', 'rot wein').correct).toBe(true);
    expect(grade('rot  wein', 'rot wein')).toMatchObject({ correct: false, firstDifference: 4, differences: [4, 5, 6, 7, 8] });
    expect(grade('rot\twein', 'rot wein').correct).toBe(false);
  });
});

describe('spelling grading: unusable answers', () => {
  it('an empty or whitespace-only answer is incorrect', () => {
    for (const answer of ['', ' ', '\t\n ']) {
      expect(grade(answer, 'Heft')).toMatchObject({ correct: false, answer: '' });
    }
  });

  it('an empty expected form matches nothing', () => {
    expect(grade('', '').correct).toBe(false);
    expect(grade('Heft', '').correct).toBe(false);
    expect(grade('Heft', '  ').correct).toBe(false);
  });

  it('an over-long answer is refused, not compared', () => {
    const cap = 'a'.repeat(SPELLING_MAX_CHARS);
    const long = 'a'.repeat(SPELLING_MAX_CHARS + 1);
    expect(grade(cap, cap).correct).toBe(true);
    expect(grade(long, long)).toMatchObject({ correct: false, tooLong: true, firstDifference: null, differences: [] });
    expect(grade(`  ${long}  `, long).tooLong).toBe(true);
    expect(grade('a pasted paragraph '.repeat(50), 'a pasted paragraph').tooLong).toBe(true);
  });
});

describe('spelling grading: character information for the result strip', () => {
  it('names the first difference and every differing position', () => {
    expect(grade('Hefd', 'Heft')).toMatchObject({ firstDifference: 3, differences: [3] });
    expect(grade('hefd', 'Heft')).toMatchObject({ firstDifference: 0, differences: [0, 3] });
    expect(grade('Hef', 'Heft')).toMatchObject({ firstDifference: 3, differences: [3] });
    expect(grade('Heftt', 'Heft')).toMatchObject({ firstDifference: 4, differences: [4] });
    expect(grade('Apfel', 'Äpfel')).toMatchObject({ firstDifference: 0, differences: [0] });
  });

  it('indexes count Unicode code points, not UTF-16 units', () => {
    // A combining long stroke has no precomposed form, so it stays a second code point after NFC.
    const base = 'x\u0338'; // two code points, three UTF-16 units
    expect(grade(`${base}Heft`, `${base}Hefd`)).toMatchObject({ firstDifference: 5, differences: [5] });
  });

  it('returns the learner form and the expected form for a wrong answer', () => {
    expect(grade('  hefd ', 'Äpfel')).toMatchObject({ correct: false, answer: 'hefd', expected: 'Äpfel' });
  });
});
