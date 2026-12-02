import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SPELLING_ANSWER_MAX_CHARS } from '../src/limits.js';
import { parseSpellingBank } from '../src/spelling/bank.js';

const read = (name) => readFileSync(new URL(`fixtures/spelling/${name}`, import.meta.url), 'utf8');
const HEADER = 'language,word,example_sentence,category\n';
const LOCALES = ['de-AT'];

describe('spelling word bank', () => {
  it('parses the valid Austrian German bank to its normalised rows and source lines', () => {
    const { ok, rows, errors } = parseSpellingBank(read('valid-bank.csv'), LOCALES);
    expect(ok).toBe(true);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Apfel', example_sentence: 'Der Apfel ist rot.', category: 'Nomen', line: 2 },
      { language: 'de-AT', word: 'Birne', example_sentence: 'Die Birne ist süß.', category: 'Nomen', line: 3 },
      { language: 'de-AT', word: 'Straße', example_sentence: 'Die Straße ist lang, breit und laut.', category: 'Nomen', line: 4 },
      { language: 'de-AT', word: 'grüßen', example_sentence: 'Wir grüßen die Nachbarn.', category: 'Verb', line: 5 },
      { language: 'de-AT', word: 'Mädchen', example_sentence: 'Das Mädchen lacht.', category: 'Nomen', line: 6 },
      { language: 'de-AT', word: 'Öl', example_sentence: '', category: 'Nomen', line: 7 },
      { language: 'de-AT', word: 'Übung', example_sentence: 'Die Übung ist leicht.', category: 'Nomen', line: 8 },
      { language: 'de-AT', word: 'Fuß', example_sentence: 'Mein Fuß tut weh.', category: 'Nomen', line: 9 },
      { language: 'de-AT', word: 'schön', example_sentence: 'Der Garten ist schön.', category: 'Adjektiv', line: 10 },
      { language: 'de-AT', word: 'Käse', example_sentence: 'Ich mag Käse.', category: 'Nomen', line: 11 },
    ]);
  });

  it('keeps a comma inside a quoted field', () => {
    const { rows, errors } = parseSpellingBank(read('quoted-comma.csv'), LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Straße', example_sentence: 'Die Straße ist lang, breit und laut.', category: 'Nomen', line: 2 },
    ]);
  });

  it('unescapes a doubled quote inside a quoted field', () => {
    const { rows, errors } = parseSpellingBank(read('escaped-quote.csv'), LOCALES);
    expect(errors).toEqual([]);
    expect(rows[0].example_sentence).toBe('Er sagte "Hallo" zu ihr.');
  });

  it('accepts CRLF line endings without a stray carriage return in a field', () => {
    const { rows, errors } = parseSpellingBank(read('crlf.csv'), LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Apfel', example_sentence: 'Der Apfel ist rot.', category: 'Nomen', line: 2 },
      { language: 'de-AT', word: 'Straße', example_sentence: 'Die Straße ist lang, breit und laut.', category: 'Nomen', line: 3 },
    ]);
  });

  it.each([
    ['inside an unquoted field', 'de-AT,Apfel,Ein\rSatz,Nomen\n'],
    ['inside a quoted field', 'de-AT,Apfel,"Ein\rSatz",Nomen\n'],
    ['after a closing quote', 'de-AT,Apfel,Ein Satz,"Nomen"\r'],
  ])('rejects a lone CR %s', (_, row) => {
    expect(parseSpellingBank(HEADER + row, LOCALES)).toEqual({
      ok: false,
      rows: [],
      errors: [{ line: 2, field: 'row', reason: 'lone carriage return is not a supported line ending' }],
    });
  });

  it('tolerates one UTF-8 BOM before the header', () => {
    const { rows, errors } = parseSpellingBank(read('bom.csv'), LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Öl', example_sentence: '', category: 'Nomen', line: 2 },
    ]);
  });

  it.each(['\n', '\r\n'])('keeps a quoted %j line break and counts later source lines', (ending) => {
    const csv = `${read('multiline-quoted.csv')}de-AT,Birne,Die Birne ist süß.,Nomen\n`.replaceAll('\n', ending);
    const { rows, errors } = parseSpellingBank(csv, LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Apfel', example_sentence: 'Der Apfel ist rot.\nEr schmeckt gut.', category: 'Nomen', line: 2 },
      { language: 'de-AT', word: 'Birne', example_sentence: 'Die Birne ist süß.', category: 'Nomen', line: 4 },
    ]);
  });

  it('tolerates a missing trailing final newline', () => {
    const csv = `${HEADER}de-AT,Apfel,Der Apfel ist rot.,Nomen`;
    const { rows, errors } = parseSpellingBank(csv, LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0].word).toBe('Apfel');
  });

  it.each(['\n', '\r\n'])('rejects a final blank record with %j endings', (ending) => {
    const csv = `${HEADER}de-AT,Apfel,,Nomen\n\n`.replaceAll('\n', ending);
    expect(parseSpellingBank(csv, LOCALES)).toEqual({
      ok: false,
      rows: [],
      errors: [{ line: 3, field: 'row', reason: expect.stringMatching(/expected 4 fields.*found 1/) }],
    });
  });

  it('trims every field', () => {
    const csv = `${HEADER}  de-AT  ,  Apfel  ,  Der Apfel ist rot.  ,  Nomen  \n`;
    const { rows, errors } = parseSpellingBank(csv, LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Apfel', example_sentence: 'Der Apfel ist rot.', category: 'Nomen', line: 2 },
    ]);
  });

  it('normalises word and example sentence to NFC', () => {
    const csv = `${HEADER}de-AT,Cafe\u0301,"Ein Cafe\u0301, bitte.",Nomen\n`;
    const { rows, errors } = parseSpellingBank(csv, LOCALES);
    expect(errors).toEqual([]);
    expect(rows[0]).toEqual({
      language: 'de-AT',
      word: 'Café',
      example_sentence: 'Ein Café, bitte.',
      category: 'Nomen',
      line: 2,
    });
  });

  it.each([
    ['duplicate-word.csv', 4, 'word', /duplicate word "Apfel".*line 2/],
    ['blank-word.csv', 3, 'word', /word is required/],
    ['blank-category.csv', 3, 'category', /category is required/],
    ['unsupported-locale.csv', 3, 'language', /unsupported language "de-DE".*supported: de-AT/],
    ['ragged-row.csv', 3, 'row', /expected 4 fields.*found 3/],
    ['wrong-header.csv', 1, 'word', /column 2 must be "word", found "wort"/],
    ['unterminated-quote.csv', 2, 'row', /unterminated quoted field/],
  ])('rejects %s with a source diagnostic', (name, line, field, reason) => {
    expect(parseSpellingBank(read(name), LOCALES)).toEqual({
      ok: false,
      rows: [],
      errors: [{ line, field, reason: expect.stringMatching(reason) }],
    });
  });

  it('treats two NFC-equivalent spellings as the same word and reports both lines', () => {
    const csv = `${HEADER}de-AT,Cafe\u0301,Ein Kaffee.,Nomen\nde-AT,Café,Noch ein Kaffee.,Nomen\n`;
    expect(parseSpellingBank(csv, LOCALES)).toEqual({
      ok: false,
      rows: [],
      errors: [{ line: 3, field: 'word', reason: expect.stringMatching(/duplicate word "Café".*line 2/) }],
    });
  });

  it('takes the supported-locale set from the caller, so a de-DE set rejects a de-AT bank', () => {
    const { rows, errors } = parseSpellingBank(read('valid-bank.csv'), ['de-DE']);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(10);
    expect(errors.every((error) => error.field === 'language')).toBe(true);
    expect(errors[0].line).toBe(2);
    expect(errors.at(-1).line).toBe(11);
    expect(errors[0].reason).toMatch(/unsupported language "de-AT"/);
  });

  it.each([
    ['word,language,example_sentence,category\n', 'language', /column 1 must be "language", found "word"/],
    ['language,word,example_sentence\n', 'category', /missing column "category"/],
    [`${HEADER.trimEnd()},notes\n`, 'notes', /extra column "notes"/],
    ['', 'header', /missing header; expected "language,word,example_sentence,category"/],
    ['\n', 'header', /missing header/],
  ])('rejects invalid header %j', (csv, field, reason) => {
    expect(parseSpellingBank(csv, LOCALES)).toEqual({
      ok: false,
      rows: [],
      errors: [{ line: 1, field, reason: expect.stringMatching(reason) }],
    });
  });

  it('rejects whitespace inside a word', () => {
    const result = parseSpellingBank(`${HEADER}de-AT,zwei Woerter,Ein Satz.,Nomen\n`, LOCALES);
    expect(result.errors[0]).toMatchObject({ line: 2, field: 'word', reason: 'word must not contain whitespace' });
  });

  it('allows large banks and fields', () => {
    const word = 'a'.repeat(121);
    const example_sentence = 'b'.repeat(1_000_001);
    const category = 'c'.repeat(81);
    expect(parseSpellingBank(`${HEADER}de-AT,${word},${example_sentence},${category}\n`, LOCALES)).toEqual({
      ok: true,
      errors: [],
      rows: [{ language: 'de-AT', word, example_sentence, category, line: 2 }],
    });
  });

  it('accepts a word exactly at the spelling answer limit and rejects one character more', () => {
    const longest = 'a'.repeat(SPELLING_ANSWER_MAX_CHARS);
    expect(parseSpellingBank(`${HEADER}de-AT,${longest},,Nomen\n`, LOCALES)).toEqual({
      ok: true,
      errors: [],
      rows: [{ language: 'de-AT', word: longest, example_sentence: '', category: 'Nomen', line: 2 }],
    });
    expect(parseSpellingBank(`${HEADER}de-AT,${longest}a,,Nomen\n`, LOCALES)).toEqual({
      ok: false,
      rows: [],
      errors: [{
        line: 2,
        field: 'word',
        reason: `word is longer than ${SPELLING_ANSWER_MAX_CHARS} characters; a spelling answer must fit the request body`,
      }],
    });
  });

  it('rejects a lone surrogate rather than normalising it during UTF-8 output', () => {
    const result = parseSpellingBank(`${HEADER}de-AT,Apfel\ud800,,Nomen\n`, LOCALES);
    expect(result.ok).toBe(false);
    expect(result.rows).toEqual([]);
    expect(result.errors).toEqual([
      { line: 2, field: 'word', reason: 'word contains an invalid UTF-16 surrogate; expected Unicode scalar values' },
    ]);
  });

  it('reports every bad row instead of stopping at the first one', () => {
    const csv = `${HEADER}de-AT,Apfel,,Nomen\nde-DE,Birne,,Nomen\n,Straße,,Nomen\n`;
    const { ok, rows, errors } = parseSpellingBank(csv, LOCALES);
    expect(ok).toBe(false);
    expect(rows).toEqual([]);
    expect(errors.map((error) => error.line)).toEqual([3, 4]);
    expect(errors.map((error) => error.field)).toEqual(['language', 'language']);
  });

  it('refuses programmer misuse loudly', () => {
    expect(() => parseSpellingBank(null, LOCALES)).toThrow(/csvText must be a string/);
    expect(() => parseSpellingBank(read('valid-bank.csv'), 'de-AT')).toThrow(/supportedLocales must be an array/);
  });
});
