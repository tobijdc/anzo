// parseSpellingBank(csvText, supportedLocales) -> { ok, rows, errors }, with no I/O.
// Pass a UTF-8-decoded string and an array of allowed BCP 47 tags. The header columns
// must be language,word,example_sentence,category in that order. CSV permits one leading
// BOM, quoted fields (including line breaks and doubled quotes), LF or CRLF (normalised to
// LF), and an optional final record terminator. Blank records are invalid; the CSV itself has no size cap.
// Fields must be well-formed Unicode and are trimmed; word and example_sentence also get NFC.
// Only example_sentence may be empty. Words cannot contain whitespace and may not exceed the
// spelling answer limit, because a longer word could never be submitted. Each language+word
// pair is unique after normalisation; duplicate reasons name the first occurrence's line.
// Success returns rows in source order with 1-based starting lines and no errors. Failure
// returns no rows and { line, field, reason } diagnostics. CSV syntax and header errors
// prevent row validation; otherwise validation continues across all rows.

import { SPELLING_ANSWER_MAX_CHARS } from '../limits.js';

const BANK_COLUMNS = ['language', 'word', 'example_sentence', 'category'];
const HEADER = BANK_COLUMNS.join(',');
const describe = (value) => (value === '' ? '(empty)' : `"${value}"`);
const failed = (errors) => ({ ok: false, rows: [], errors });

function parseCsv(text) {
  const records = [];
  const errors = [];
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  let field = '';
  let fields = [];
  let line = 1;
  let recordLine = 1;
  let quoteLine = null;
  let afterQuote = false;

  const endField = () => {
    fields.push(field);
    field = '';
    afterQuote = false;
  };
  const endRecord = () => {
    endField();
    records.push({ line: recordLine, fields });
    fields = [];
  };

  for (let i = 0; i < src.length; i += 1) {
    let ch = src[i];
    if (ch === '\r') {
      if (src[i + 1] !== '\n') {
        errors.push({ line, field: 'row', reason: 'lone carriage return is not a supported line ending' });
        field += ch;
        afterQuote = false;
        continue;
      }
      ch = '\n';
      i += 1;
    }

    if (quoteLine !== null) {
      if (ch !== '"') {
        field += ch;
        if (ch === '\n') line += 1;
      } else if (src[i + 1] === '"') {
        field += '"';
        i += 1;
      } else {
        quoteLine = null;
        afterQuote = true;
      }
    } else if (ch === '\n') {
      endRecord();
      line += 1;
      recordLine = line;
    } else if (ch === ',') {
      endField();
    } else if (!afterQuote && ch === '"' && field === '') {
      quoteLine = line;
    } else {
      if (afterQuote) {
        errors.push({ line, field: 'row', reason: `unexpected character ${describe(ch)} after a closing quote` });
        afterQuote = false;
      } else if (ch === '"') {
        errors.push({ line, field: 'row', reason: 'unexpected double quote inside an unquoted field' });
      }
      field += ch;
    }
  }

  if (quoteLine !== null) {
    errors.push({ line: quoteLine, field: 'row', reason: 'unterminated quoted field' });
  } else if (fields.length > 0 || field !== '' || afterQuote) {
    endRecord();
  }

  return { records, errors };
}

function headerError(fields) {
  if (fields.length === 0 || (fields.length === 1 && fields[0] === '')) {
    return {
      line: 1,
      field: 'header',
      reason: `missing header; expected "${HEADER}"`,
    };
  }
  const mismatch = (field, reason) => ({ line: 1, field, reason: `${reason}; header must be exactly "${HEADER}"` });
  for (const [i, expected] of BANK_COLUMNS.entries()) {
    const actual = fields[i];
    if (actual === undefined) return mismatch(expected, `missing column ${describe(expected)}`);
    if (actual !== expected) {
      return mismatch(expected, `column ${i + 1} must be ${describe(expected)}, found ${describe(actual)}`);
    }
  }
  const extra = fields[BANK_COLUMNS.length];
  return extra === undefined ? null : mismatch(extra, `unexpected extra column ${describe(extra)}`);
}

export function parseSpellingBank(csvText, supportedLocales) {
  if (typeof csvText !== 'string') throw new TypeError('parseSpellingBank: csvText must be a string');
  if (!Array.isArray(supportedLocales)) throw new TypeError('parseSpellingBank: supportedLocales must be an array');
  const parsed = parseCsv(csvText);
  if (parsed.errors.length > 0) return failed(parsed.errors);
  const badHeader = headerError(parsed.records[0]?.fields ?? []);
  if (badHeader) return failed([badHeader]);

  const supported = new Set(supportedLocales);
  const seen = new Map();
  const rows = [];
  const errors = [];

  for (let r = 1; r < parsed.records.length; r += 1) {
    const { line, fields } = parsed.records[r];
    if (fields.length !== BANK_COLUMNS.length) {
      errors.push({
        line,
        field: 'row',
        reason: `expected ${BANK_COLUMNS.length} fields (${BANK_COLUMNS.join(', ')}), found ${fields.length}`,
      });
      continue;
    }

    const errorsBefore = errors.length;
    for (const [i, field] of BANK_COLUMNS.entries()) {
      if (!fields[i].isWellFormed()) {
        errors.push({ line, field, reason: `${field} contains an invalid UTF-16 surrogate; expected Unicode scalar values` });
      }
    }
    if (errors.length > errorsBefore) continue;

    const language = fields[0].trim();
    const word = fields[1].trim().normalize('NFC');
    const exampleSentence = fields[2].trim().normalize('NFC');
    const category = fields[3].trim();

    if (language === '') {
      errors.push({ line, field: 'language', reason: 'language is required' });
    } else if (!supported.has(language)) {
      errors.push({
        line,
        field: 'language',
        reason: `unsupported language "${language}"; supported: ${supported.size > 0 ? [...supported].join(', ') : '(none given)'}`,
      });
    }

    if (word === '') {
      errors.push({ line, field: 'word', reason: 'word is required' });
    } else if (/\s/u.test(word)) {
      errors.push({ line, field: 'word', reason: 'word must not contain whitespace' });
    } else if (word.length > SPELLING_ANSWER_MAX_CHARS) {
      errors.push({
        line,
        field: 'word',
        reason: `word is longer than ${SPELLING_ANSWER_MAX_CHARS} characters; a spelling answer must fit the request body`,
      });
    }

    if (category === '') {
      errors.push({ line, field: 'category', reason: 'category is required' });
    }

    if (language !== '' && word !== '') {
      const key = `${language}\u0000${word}`;
      const firstLine = seen.get(key);
      if (firstLine !== undefined) {
        errors.push({
          line,
          field: 'word',
          reason: `duplicate word "${word}" for language "${language}" (first seen on line ${firstLine})`,
        });
      } else {
        seen.set(key, line);
      }
    }

    if (errors.length === 0) {
      rows.push({ language, word, example_sentence: exampleSentence, category, line });
    }
  }

  return errors.length > 0 ? failed(errors) : { ok: true, rows, errors };
}
