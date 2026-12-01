// The spelling bank parser and validator: real CSV quoting, trimming/NFC, locale and duplicate rules.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSpellingBank } from '../src/spelling/bank.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures/spelling');
const read = (name) => fs.readFileSync(path.join(fixtures, name), 'utf8');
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
    expect(rows.every((row) => !JSON.stringify(row).includes('\\r'))).toBe(true);
  });

  it('rejects lone CR as a line ending inside quoted and unquoted fields', () => {
    const inputs = [
      `${HEADER}de-AT,Apfel,Ein\rSatz,Nomen\n`,
      `${HEADER}de-AT,Apfel,"Ein\rSatz",Nomen\n`,
      `${HEADER}de-AT,Apfel,Ein Satz,"Nomen"\r`,
    ];

    for (const input of inputs) {
      const result = parseSpellingBank(input, LOCALES);
      expect(result.ok).toBe(false);
      expect(result.rows).toEqual([]);
      expect(result.errors).toContainEqual({
        line: 2,
        field: 'row',
        reason: 'lone carriage return is not a supported line ending',
      });
    }
  });

  it('tolerates one UTF-8 BOM before the header', () => {
    const { rows, errors } = parseSpellingBank(read('bom.csv'), LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Öl', example_sentence: '', category: 'Nomen', line: 2 },
    ]);
  });

  it('keeps a line break inside a quoted field and counts later source lines from it', () => {
    const { rows, errors } = parseSpellingBank(read('multiline-quoted.csv'), LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { language: 'de-AT', word: 'Apfel', example_sentence: 'Der Apfel ist rot.\nEr schmeckt gut.', category: 'Nomen', line: 2 },
    ]);

    const csv = `${HEADER}de-AT,Apfel,"Der Apfel ist rot.\nEr schmeckt gut.",Nomen\nde-AT,Birne,Die Birne ist süß.,Nomen\n`;
    const withNextRow = parseSpellingBank(csv, LOCALES);
    expect(withNextRow.errors).toEqual([]);
    expect(withNextRow.rows[1].line).toBe(4);
  });

  it('tolerates a missing trailing final newline', () => {
    const csv = `${HEADER}de-AT,Apfel,Der Apfel ist rot.,Nomen`;
    const { rows, errors } = parseSpellingBank(csv, LOCALES);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0].word).toBe('Apfel');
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

  it('treats two NFC-equivalent spellings as the same word and reports both lines', () => {
    const csv = `${HEADER}de-AT,Cafe\u0301,Ein Kaffee.,Nomen\nde-AT,Café,Noch ein Kaffee.,Nomen\n`;
    const { ok, rows, errors } = parseSpellingBank(csv, LOCALES);
    expect(ok).toBe(false);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 3, field: 'word' });
    expect(errors[0].reason).toMatch(/duplicate word "Café"/);
    expect(errors[0].reason).toMatch(/line 2/);
  });

  it('rejects a duplicate language + word with both line numbers', () => {
    const { ok, rows, errors } = parseSpellingBank(read('duplicate-word.csv'), LOCALES);
    expect(ok).toBe(false);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 4, field: 'word' });
    expect(errors[0].reason).toMatch(/duplicate word "Apfel"/);
    expect(errors[0].reason).toMatch(/line 2/);
  });

  it('rejects a blank word', () => {
    const { ok, rows, errors } = parseSpellingBank(read('blank-word.csv'), LOCALES);
    expect(ok).toBe(false);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 3, field: 'word' });
    expect(errors[0].reason).toMatch(/word is required/);
  });

  it('rejects a blank category', () => {
    const { ok, rows, errors } = parseSpellingBank(read('blank-category.csv'), LOCALES);
    expect(ok).toBe(false);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 3, field: 'category' });
    expect(errors[0].reason).toMatch(/category is required/);
  });

  it('reports an unsupported locale against the caller-supplied set', () => {
    const { ok, rows, errors } = parseSpellingBank(read('unsupported-locale.csv'), LOCALES);
    expect(ok).toBe(false);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 3, field: 'language' });
    expect(errors[0].reason).toMatch(/unsupported language "de-DE"/);
    expect(errors[0].reason).toMatch(/supported: de-AT/);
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

  it('rejects a ragged row with the wrong number of fields', () => {
    const { ok, rows, errors } = parseSpellingBank(read('ragged-row.csv'), LOCALES);
    expect(ok).toBe(false);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 3, field: 'row' });
    expect(errors[0].reason).toMatch(/expected 4 fields/);
    expect(errors[0].reason).toMatch(/found 3/);
  });

  it('rejects a renamed header column, naming the problem', () => {
    const { rows, errors } = parseSpellingBank(read('wrong-header.csv'), LOCALES);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 1, field: 'word' });
    expect(errors[0].reason).toMatch(/column 2 must be "word", found "wort"/);
  });

  it('rejects a reordered header, a missing column and an extra column', () => {
    const reordered = parseSpellingBank('word,language,example_sentence,category\n', LOCALES);
    expect(reordered.errors[0]).toMatchObject({ line: 1, field: 'language' });
    expect(reordered.errors[0].reason).toMatch(/column 1 must be "language", found "word"/);

    const missing = parseSpellingBank('language,word,example_sentence\n', LOCALES);
    expect(missing.errors[0]).toMatchObject({ line: 1, field: 'category' });
    expect(missing.errors[0].reason).toMatch(/missing column "category"/);

    const extra = parseSpellingBank(`${HEADER.trimEnd()},notes\n`, LOCALES);
    expect(extra.errors[0]).toMatchObject({ line: 1, field: 'notes' });
    expect(extra.errors[0].reason).toMatch(/extra column "notes"/);
  });

  it('rejects a missing or empty header', () => {
    const missing = parseSpellingBank('', LOCALES);
    expect(missing.errors).toEqual([{ line: 1, field: 'header', reason: 'missing header; expected "language,word,example_sentence,category"' }]);

    const empty = parseSpellingBank('\n', LOCALES);
    expect(empty.errors[0]).toMatchObject({ line: 1, field: 'header' });
  });

  it('fails loudly on an unterminated quoted field', () => {
    const { rows, errors } = parseSpellingBank(read('unterminated-quote.csv'), LOCALES);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 2, field: 'row' });
    expect(errors[0].reason).toMatch(/unterminated quoted field/);
  });

  it('rejects whitespace inside a word and an over-long word', () => {
    const spaced = parseSpellingBank(`${HEADER}de-AT,zwei Woerter,Ein Satz.,Nomen\n`, LOCALES);
    expect(spaced.errors[0]).toMatchObject({ line: 2, field: 'word' });
    expect(spaced.errors[0].reason).toMatch(/must not contain whitespace/);

    const long = parseSpellingBank(`${HEADER}de-AT,${'a'.repeat(121)},Ein Satz.,Nomen\n`, LOCALES);
    expect(long.ok).toBe(false);
    expect(long.rows).toEqual([]);
    expect(long.errors[0]).toMatchObject({ line: 2, field: 'word' });
    expect(long.errors[0].reason).toMatch(/maximum is 120/);
  });

  it('enforces sentence, category and whole-input limits independently of exported constants', () => {
    const ordinary = parseSpellingBank(`${HEADER}de-AT,Apfel,Ein Satz.,Nomen\n`, LOCALES);
    expect(ordinary.ok).toBe(true);
    expect(ordinary.rows).toHaveLength(1);

    const longSentence = parseSpellingBank(`${HEADER}de-AT,Apfel,${'a'.repeat(401)},Nomen\n`, LOCALES);
    expect(longSentence.ok).toBe(false);
    expect(longSentence.rows).toEqual([]);
    expect(longSentence.errors[0]).toMatchObject({ line: 2, field: 'example_sentence' });
    expect(longSentence.errors[0].reason).toMatch(/maximum is 400/);

    const longCategory = parseSpellingBank(`${HEADER}de-AT,Apfel,,${'a'.repeat(81)}\n`, LOCALES);
    expect(longCategory.ok).toBe(false);
    expect(longCategory.rows).toEqual([]);
    expect(longCategory.errors[0]).toMatchObject({ line: 2, field: 'category' });
    expect(longCategory.errors[0].reason).toMatch(/maximum is 80/);

    const oversized = parseSpellingBank(`${HEADER}${'x'.repeat(1_000_001)}`, LOCALES);
    expect(oversized.ok).toBe(false);
    expect(oversized.rows).toEqual([]);
    expect(oversized.errors[0]).toMatchObject({ line: 1, field: 'file' });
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
