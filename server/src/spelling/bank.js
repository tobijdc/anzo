// Spelling word bank: pure CSV parsing and validation for the parent's word bank.
//
// Contract
// --------
// parseSpellingBank(csvText, supportedLocales) -> { ok, rows, errors }
//
// csvText is the complete bank as a UTF-8-decoded string. The header must be exactly
// `language,word,example_sentence,category` in that order; one leading UTF-8 BOM is
// tolerated. The CSV parser handles quoted fields, `""` for a quote inside a quoted
// field, LF and CRLF line endings, a trailing final newline, and
// quoted fields that contain line breaks. It never splits naively on commas.
//
// supportedLocales is the caller's set of allowed BCP 47 language tags, for example
// `['de-AT']`. The module never hardcodes a locale.
//
// Rows are trimmed field by field. `word` and `example_sentence` are normalised to
// Unicode NFC. `example_sentence` may be empty (or whitespace only); the other fields
// must be non-empty. A word may not contain whitespace inside it. Maximum lengths are 120 code points
// for a word, 400 for an example sentence, and 80 for a category. Input over 1,000,000 code units is refused.
// A result with any error is not ok and always has empty rows.
//
// The same trimmed, NFC `language` + `word` pair may occur only once. The second
// occurrence is an error whose reason names the first line, so both source lines are
// reported.
//
// The module reports every row error it can (not just the first), so a parent can fix
// the bank in one revision. The only fail-fast cases are structural: a CSV syntax
// error or a bad header stops row validation because the columns are not trustworthy.
// Structural errors use the field names `file`, `header` or `row`.
//
// On success, `rows` contains every normalized row in source order, each with its
// 1-based source `line` (the line where the record starts); `ok` is true and `errors`
// is empty. On any error, `ok` is false and `rows` is empty. `errors` holds
// `{ line, field, reason }` with 1-based line numbers, the offending field and a short
// human-readable reason. Card ids, database writes and audio belong to later import
// stages, not here.

export const BANK_COLUMNS = ['language', 'word', 'example_sentence', 'category'];
export const MAX_WORD_LENGTH = 120;
export const MAX_EXAMPLE_SENTENCE_LENGTH = 400;
export const MAX_CATEGORY_LENGTH = 80;
export const MAX_BANK_TEXT_LENGTH = 1_000_000;

const codePointLength = (value) => Array.from(value).length;

function hasOnlyUnicodeScalars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const describe = (value) => (value === '' ? '(empty)' : `"${value}"`);

function parseCsv(text) {
  const records = [];
  const errors = [];
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  let field = '';
  let fields = [];
  let line = 1;
  let recordLine = 1;
  let quoteLine = 1;
  let inQuotes = false;
  let afterQuote = false;
  let i = 0;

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

  while (i < src.length) {
    const ch = src[i];

    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        afterQuote = true;
        i += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && src[i + 1] !== '\n') {
          errors.push({ line, field: 'row', reason: 'lone carriage return is not a supported line ending' });
          field += ch;
          i += 1;
          continue;
        }
        i += ch === '\r' ? 2 : 1;
        field += '\n';
        line += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (afterQuote) {
      if (ch === ',') {
        endField();
        i += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && src[i + 1] !== '\n') {
          errors.push({ line, field: 'row', reason: 'lone carriage return is not a supported line ending' });
          afterQuote = false;
          field += ch;
          i += 1;
          continue;
        }
        endRecord();
        i += ch === '\r' ? 2 : 1;
        line += 1;
        recordLine = line;
        continue;
      }
      errors.push({ line, field: 'row', reason: `unexpected character ${describe(ch)} after a closing quote` });
      afterQuote = false;
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      if (field !== '') {
        errors.push({ line, field: 'row', reason: 'unexpected double quote inside an unquoted field' });
        field += ch;
        i += 1;
        continue;
      }
      inQuotes = true;
      quoteLine = line;
      i += 1;
      continue;
    }

    if (ch === ',') {
      endField();
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] !== '\n') {
        errors.push({ line, field: 'row', reason: 'lone carriage return is not a supported line ending' });
        field += ch;
        i += 1;
        continue;
      }
      const width = ch === '\r' ? 2 : 1;
      const atEof = i + width === src.length;
      if (atEof && fields.length === 0 && field === '') {
        i += width;
        continue;
      }
      endRecord();
      i += width;
      line += 1;
      recordLine = line;
      continue;
    }

    field += ch;
    i += 1;
  }

  if (inQuotes) {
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
      reason: `missing header; expected "${BANK_COLUMNS.join(',')}"`,
    };
  }
  const common = Math.min(fields.length, BANK_COLUMNS.length);
  for (let i = 0; i < common; i += 1) {
    if (fields[i] !== BANK_COLUMNS[i]) {
      return {
        line: 1,
        field: BANK_COLUMNS[i],
        reason: `column ${i + 1} must be ${describe(BANK_COLUMNS[i])}, found ${describe(fields[i])}; header must be exactly "${BANK_COLUMNS.join(',')}"`,
      };
    }
  }
  if (fields.length < BANK_COLUMNS.length) {
    const missing = BANK_COLUMNS[fields.length];
    return {
      line: 1,
      field: missing,
      reason: `missing column ${describe(missing)}; header must be exactly "${BANK_COLUMNS.join(',')}"`,
    };
  }
  if (fields.length > BANK_COLUMNS.length) {
    const extra = fields[BANK_COLUMNS.length];
    return {
      line: 1,
      field: extra,
      reason: `unexpected extra column ${describe(extra)}; header must be exactly "${BANK_COLUMNS.join(',')}"`,
    };
  }
  return null;
}

function checkLength(errors, line, field, value, maximum) {
  const length = codePointLength(value);
  if (length > maximum) {
    errors.push({ line, field, reason: `${field} is ${length} code points long; the maximum is ${maximum}` });
  }
}

/**
 * Parse and validate the parent's spelling word bank. See the contract at the top of this file.
 */
export function parseSpellingBank(csvText, supportedLocales) {
  if (typeof csvText !== 'string') throw new TypeError('parseSpellingBank: csvText must be a string');
  if (!Array.isArray(supportedLocales)) throw new TypeError('parseSpellingBank: supportedLocales must be an array');
  if (csvText.length > MAX_BANK_TEXT_LENGTH) {
    return {
      ok: false,
      rows: [],
      errors: [{
        line: 1,
        field: 'file',
        reason: `bank text is ${csvText.length} code units long; the maximum is ${MAX_BANK_TEXT_LENGTH}`,
      }],
    };
  }

  const parsed = parseCsv(csvText);
  if (parsed.errors.length > 0) return { ok: false, rows: [], errors: parsed.errors };
  if (parsed.records.length === 0) return { ok: false, rows: [], errors: [headerError([])] };

  const header = parsed.records[0];
  const badHeader = headerError(header.fields);
  if (badHeader) return { ok: false, rows: [], errors: [badHeader] };

  const supported = new Set(supportedLocales);
  const seen = new Map();
  const rows = [];
  const errors = [];

  for (let r = 1; r < parsed.records.length; r += 1) {
    const record = parsed.records[r];
    const line = record.line;
    const errorsBefore = errors.length;

    if (record.fields.length !== BANK_COLUMNS.length) {
      errors.push({
        line,
        field: 'row',
        reason: `expected ${BANK_COLUMNS.length} fields (${BANK_COLUMNS.join(', ')}), found ${record.fields.length}`,
      });
      continue;
    }

    const invalidScalarFields = record.fields
      .map((value, index) => hasOnlyUnicodeScalars(value) ? null : BANK_COLUMNS[index])
      .filter(Boolean);
    if (invalidScalarFields.length > 0) {
      for (const field of invalidScalarFields) {
        errors.push({ line, field, reason: `${field} contains an invalid UTF-16 surrogate; expected Unicode scalar values` });
      }
      continue;
    }

    const language = record.fields[0].trim();
    const word = record.fields[1].trim().normalize('NFC');
    const exampleSentence = record.fields[2].trim().normalize('NFC');
    const category = record.fields[3].trim();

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
    } else {
      if (/\s/u.test(word)) errors.push({ line, field: 'word', reason: 'word must not contain whitespace' });
      checkLength(errors, line, 'word', word, MAX_WORD_LENGTH);
    }

    checkLength(errors, line, 'example_sentence', exampleSentence, MAX_EXAMPLE_SENTENCE_LENGTH);

    if (category === '') {
      errors.push({ line, field: 'category', reason: 'category is required' });
    } else {
      checkLength(errors, line, 'category', category, MAX_CATEGORY_LENGTH);
    }

    if (language !== '' && word !== '') {
      const key = `${language}\u0000${word}`;
      if (seen.has(key)) {
        const firstLine = seen.get(key);
        errors.push({
          line,
          field: 'word',
          reason: `duplicate word "${word}" for language "${language}" (first seen on line ${firstLine})`,
        });
      } else {
        seen.set(key, line);
      }
    }

    if (errors.length === errorsBefore) {
      rows.push({ language, word, example_sentence: exampleSentence, category, line });
    }
  }

  return errors.length > 0 ? { ok: false, rows: [], errors } : { ok: true, rows, errors };
}
