// parseSpellingClues(jsonlText, bankRows) -> { ok, cluesByWord, errors, warnings }, with no I/O.
// The explanation sidecar of a spelling bank: one JSON object per line holding exactly the two members "word" and
// "clue", joined to the CSV's rows by the trimmed NFC word, case-sensitively. The file must explain every card exactly
// once and must not spell the word out. A clue is not a language test: the checks below block what would give the
// spelling away or break the text's display form, and report the doubtful rest (a three-letter word inside a longer one,
// a card inside another card's clue or word, a case pair) as a warning. Warnings never block; only `ok` decides.
//
// The parse is deliberately strict: at most one leading BOM, LF or CRLF, an optional final line terminator, no blank
// lines and no bare CR; every line is one object with exactly the two members above, each a well-formed string. A
// duplicate member is caught by a small scanner *before* JSON.parse could silently keep the last one, so no comma split
// ever looks at a string value. Byte input is decoded by decodeUtf8Strict(): a broken byte sequence is an error, never
// U+FFFD.
//
// The diagnostics are { source, line, field, code, reason }: source is 'clues' or 'bank', line the 1-based physical line
// of that source (for a bank row its CSV starting line), field the member or column, code one of the codes below. Words
// and matched text in a reason are JSON-escaped. The order is the input order — the bank, then the sidecar's lines, then
// the cards without a clue — so the same input always reports the same list.
//
// Codes (errors): invalid_row, invalid_utf8, unsupported_locale, unsupported_word, unknown_word, duplicate_word,
// missing_clue, invalid_chars, invalid_length, target_leak, spelling_hint, duplicate_clue.
// Codes (warnings): partial_match, notable_subword, case_pair.
// The same warnings are also returned per word as `warningsByWord: Map<word, code[]>` in bank order, so a caller such as
// the review snapshot can show them next to the row without parsing reason strings. The map is not hashed and never
// decides anything.
//
// Only the leak search folds a clue (NFC, de-AT lower case, ß → ss, and twice more with ä/ö/ü → a/o/u and → ae/oe/ue);
// the join, the display form and any later grading use the unfolded strings.

/** The one locale the clue mode serves, whatever locales a caller injects elsewhere. */
export const CLUE_LOCALE = 'de-AT';
export const CLUE_MIN_CODEPOINTS = 8;
export const CLUE_MAX_CODEPOINTS = 160;

/** The inflections the stem rule may drop, tried in this order, the first match only and never recursively. */
export const STEM_ENDINGS = Object.freeze(['test', 'tet', 'ten', 'est', 'ern', 'eln', 'en', 'er', 'es', 'em', 'st', 'te', 'e', 'n', 's', 't']);
/** "Ei" against exactly these whole forms, never against "ein", "bei" or "Zeit". */
export const EI_INFLECTIONS = Object.freeze(['eier', 'eiern', 'eies', 'eis']);
/** The short compound stems that stay open to "Rad" ("Fahrrad", "Fahrräder"). */
export const RAD_STEMS = Object.freeze(['rad', 'rader']);
/**
 * Whether a longer token is a compound of a short RAD_STEMS form: the singular stem "rad" admits both compound endings
 * ("Fahrrad", "Fahrräder"), the plural "rader" only its own ending ("Fahrräder"; "Räder" ↔ "Fahrrad" stays open).
 */
const radCompound = (shorter, longer) => (shorter === 'rad'
  ? RAD_STEMS.some((stem) => longer.length > stem.length && longer.endsWith(stem))
  : longer.length > shorter.length && longer.endsWith(shorter));
/** "Ei" at the end of exactly these compounds. */
export const EI_COMPOUNDS = Object.freeze(['rührei', 'hühnerei']);
/** The clue letters plus the three joiners a bank word may carry. */
const WORD_CHARS = /^[A-Za-zÄÖÜäöüßẞ'’-]+$/u;
/** The alphabet a displayed clue may use: letters, the ASCII space and this punctuation. */
const CLUE_CHAR = /^[A-Za-zÄÖÜäöüßẞ.,!?;:()'’-]$/u;
const LETTERS_ONLY = /[^\p{L}]+/gu;
const SOURCE_CLUES = 'clues';
const SOURCE_BANK = 'bank';
const WORD_FIELD = 'word';
const CLUE_FIELD = 'clue';
const ROW_FIELD = 'row';

/** The members a clue row may carry, and the only ones it must carry. */
export const CLUE_MEMBERS = Object.freeze([WORD_FIELD, CLUE_FIELD]);

/** A JSON-escaped rendering for a diagnostic: control characters and quotes never break the line. */
const quote = (text) => JSON.stringify(text);

/** U+FEFF at the very start of a string, if any. */
const BOM = '\uFEFF';

/**
 * Decode bytes as strict UTF-8: a broken sequence is an error, not U+FFFD. One leading BOM is left in place, because the
 * bank parser removes its own and the clue parser starts by removing one too. The one file helper both share.
 */
export function decodeUtf8Strict(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    return { ok: true, reason: null, text };
  } catch {
    return { ok: false, reason: 'the file is not valid UTF-8; expected bytes without replacement characters', text: null };
  }
}

/** The displayed, hashed and stored form of a clue: NFC, ASCII spaces outside removed, inner runs collapsed to one. */
export function foldClueSpaces(text) {
  return text.replace(/^ +/u, '').replace(/ +$/u, '').replace(/ {2,}/gu, ' ');
}

/** The folded form only the leak search uses: NFC, de-AT lower case, ß/ẞ → ss. Never the join and never the grading. */
export function foldForSearch(text) {
  return text.normalize('NFC').toLocaleLowerCase(CLUE_LOCALE).replace(/ß/gu, 'ss');
}

/** The three folds the leak tests run on both sides: as folded, ä/ö/ü → a/o/u, ä/ö/ü → ae/oe/ue. */
const UMLAUT_FOLDS = Object.freeze([
  (text) => text,
  (text) => text.replace(/ä/gu, 'a').replace(/ö/gu, 'o').replace(/ü/gu, 'u'),
  (text) => text.replace(/ä/gu, 'ae').replace(/ö/gu, 'oe').replace(/ü/gu, 'ue'),
]);

/** The code points of a string (a surrogate pair counts once). */
const codepointCount = (text) => [...text].length;

/** Read one JSON string literal starting at src[i] === '"' → { ok, value, end } or { ok: false, reason }. */
function scanJsonString(src, i) {
  let value = '';
  let at = i + 1;
  while (at < src.length) {
    const ch = src[at];
    if (ch === '"') return { ok: true, value, end: at + 1 };
    if (ch === '\\') {
      const escape = src[at + 1];
      if (escape === 'u') {
        const hex = src.slice(at + 2, at + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { ok: false, reason: `invalid \\u escape ${quote(`\\u${hex}`)}` };
        value += String.fromCharCode(Number.parseInt(hex, 16));
        at += 6;
        continue;
      }
      const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[escape];
      if (simple === undefined) return { ok: false, reason: `invalid escape ${quote(`\\${escape ?? ''}`)} in a JSON string` };
      value += simple;
      at += 2;
      continue;
    }
    if (ch < ' ') return { ok: false, reason: `unescaped control character ${quote(ch)} in a JSON string` };
    value += ch;
    at += 1;
  }
  return { ok: false, reason: 'unterminated JSON string' };
}

/**
 * Scan one line as exactly one JSON object with exactly the members "word" and "clue", each a well-formed string, in any
 * order. A duplicate member is reported here, before JSON.parse could overwrite the first value with the second.
 * Returns { ok: true, word, clue } or { ok: false, field, code, reason, word } where `word` is whatever could be read.
 */
export function scanClueRow(line) {
  let at = 0;
  const members = new Map();
  const skipSpace = () => {
    while (at < line.length && (line[at] === ' ' || line[at] === '\t')) at += 1;
  };
  const readWord = () => (typeof members.get(WORD_FIELD) === 'string' ? members.get(WORD_FIELD) : null);
  const failed = (field, reason) => ({ ok: false, field, code: 'invalid_row', reason, word: readWord() });

  skipSpace();
  if (line[at] !== '{') return failed(ROW_FIELD, `expected one JSON object with ${quote(WORD_FIELD)} and ${quote(CLUE_FIELD)}`);
  at += 1;
  skipSpace();
  if (line[at] === '}') {
    at += 1;
  } else {
    for (;;) {
      skipSpace();
      if (line[at] !== '"') return failed(ROW_FIELD, 'expected a member name in double quotes');
      const key = scanJsonString(line, at);
      if (!key.ok) return failed(ROW_FIELD, key.reason);
      at = key.end;
      if (members.has(key.value)) return failed(key.value, `duplicate member ${quote(key.value)}`);
      skipSpace();
      if (line[at] !== ':') return failed(key.value, `expected ":" after the member ${quote(key.value)}`);
      at += 1;
      skipSpace();
      if (line[at] !== '"') return failed(key.value, `the member ${quote(key.value)} must be a JSON string`);
      const value = scanJsonString(line, at);
      if (!value.ok) return failed(key.value, value.reason);
      at = value.end;
      members.set(key.value, value.value);
      skipSpace();
      if (line[at] === ',') {
        at += 1;
        continue;
      }
      if (line[at] === '}') {
        at += 1;
        break;
      }
      return failed(key.value, `expected "," or "}" after the member ${quote(key.value)}`);
    }
  }
  skipSpace();
  if (at !== line.length) return failed(ROW_FIELD, 'unexpected text after the JSON object');

  for (const key of members.keys()) {
    if (!CLUE_MEMBERS.includes(key)) {
      return failed(key, `unknown member ${quote(key)}; a clue row has exactly ${quote(WORD_FIELD)} and ${quote(CLUE_FIELD)}`);
    }
  }
  for (const key of CLUE_MEMBERS) {
    if (!members.has(key)) return failed(key, `missing member ${quote(key)}`);
  }
  for (const field of CLUE_MEMBERS) {
    if (!members.get(field).isWellFormed()) {
      return failed(field, `the member ${quote(field)} contains an unpaired surrogate; expected Unicode scalar values`);
    }
  }
  return { ok: true, field: null, code: null, reason: null, word: members.get(WORD_FIELD), clue: members.get(CLUE_FIELD) };
}

/** Split the text into its physical lines, reporting a bare CR and blank lines. A final line terminator adds no line. */
function splitClueLines(text) {
  const lines = [];
  const errors = [];
  let pos = 0;
  let number = 1;
  for (;;) {
    const newline = text.indexOf('\n', pos);
    const end = newline === -1 ? text.length : newline;
    let content = text.slice(pos, end);
    const last = newline === -1;
    // Only a CR that belongs to a CRLF pair is a line terminator; a final CR without LF is a bare CR.
    if (newline !== -1 && content.endsWith('\r')) content = content.slice(0, -1);
    const bareCr = content.includes('\r');
    if (last && content === '' && !bareCr) break;
    if (bareCr) {
      // A bare CR is the line's one diagnosis: the line is not also reported as broken JSON.
      errors.push({ line: number, field: ROW_FIELD, code: 'invalid_row', reason: 'lone carriage return is not a supported line ending' });
    } else if (content.trim() === '') {
      errors.push({ line: number, field: ROW_FIELD, code: 'invalid_row', reason: 'blank lines are not allowed' });
    } else {
      lines.push({ number, text: content });
    }
    if (last) break;
    number += 1;
    pos = end + 1;
  }
  return { lines, errors };
}

/**
 * Why a clue cannot be displayed: the specific characters first, the shape of the cleaned text only when every
 * character is allowed. Returns a list of { code, reason }, empty when the clue is displayable.
 */
function clueDisplayProblems(clue) {
  const text = clue.normalize('NFC');
  const problems = [];
  const seen = new Set();
  const note = (reason) => {
    if (seen.has(reason)) return;
    seen.add(reason);
    problems.push({ code: 'invalid_chars', reason });
  };
  const seenClass = new Set();
  const noteOnce = (kind, reason) => {
    if (seenClass.has(kind)) return;
    seenClass.add(kind);
    note(reason);
  };
  for (const ch of text) {
    if (ch === ' ') continue;
    if (ch === '\t') note('a tab');
    else if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') note('a line break');
    else if (ch === BOM) note('a byte-order mark');
    else if (/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/u.test(ch)) note(`the control or invisible character ${quote(ch)}`);
    else if (/\p{M}/u.test(ch)) note(`the combining mark ${quote(ch)}`);
    else if (/\p{N}/u.test(ch)) noteOnce('digit', `the digit ${quote(ch)}`);
    else if (ch === '€') note(`the euro sign ${quote(ch)}`);
    else if (ch === '<' || ch === '>') note('HTML markup');
    else if (/\p{Zs}/u.test(ch)) note(`the space character ${quote(ch)}`);
    else if (!CLUE_CHAR.test(ch)) note(`the character ${quote(ch)}`);
  }
  if (problems.length > 0) return problems;

  const value = foldClueSpaces(text);
  if (!/\p{L}/u.test(value)) return [{ code: 'invalid_chars', reason: 'at least one letter is required' }];
  const length = codepointCount(value);
  if (length < CLUE_MIN_CODEPOINTS || length > CLUE_MAX_CODEPOINTS) {
    return [{ code: 'invalid_length', reason: `${length} code points; a clue has ${CLUE_MIN_CODEPOINTS} to ${CLUE_MAX_CODEPOINTS}` }];
  }
  return [];
}

/** The maximal letter sequences of a clue, with their original text and offsets (never JavaScript's \b). */
function clueTokens(clue) {
  const text = clue.normalize('NFC');
  const tokens = [];
  for (const match of text.matchAll(/\p{L}+/gu)) {
    const original = match[0];
    tokens.push({ text: original, start: match.index, end: match.index + original.length, folded: foldForSearch(original) });
  }
  return tokens;
}

/** The tokens a hyphen or apostrophe joins into one written unit ("T-Shirt" → the group "T-Shirt"). */
function clueGroups(clue) {
  const text = clue.normalize('NFC');
  const groups = [];
  for (const match of text.matchAll(/\p{L}+(?:[-'’]\p{L}+)+/gu)) {
    const original = match[0];
    groups.push({
      text: original,
      start: match.index,
      end: match.index + original.length,
      folded: foldForSearch(original.replace(LETTERS_ONLY, '')),
    });
  }
  return groups;
}

/** Every unit of a clue — its tokens and its joined groups — folded once, duplicates removed by folding. */
function clueUnits(clue) {
  const units = [];
  const seen = new Set();
  for (const unit of [...clueTokens(clue), ...clueGroups(clue)]) {
    if (seen.has(unit.folded)) continue;
    seen.add(unit.folded);
    units.push({ text: unit.text, folded: unit.folded });
  }
  return units;
}

/**
 * Every run of two or more consecutive whole tokens, joined ("Scha rf" → "scharf", "F.a.d" → "fad"). Runs are built by
 * appending one token at a time and stop as soon as their folded length exceeds the longest possible folded target, so a
 * long clue never materialises quadratic strings that could not match. The result keeps the old order: shorter runs first,
 * then by position.
 */
function clueTokenRuns(clue, maxFoldedLength = Infinity) {
  const tokens = clueTokens(clue);
  const text = clue.normalize('NFC');
  const bySize = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    let folded = '';
    for (let j = i; j < tokens.length; j += 1) {
      folded += tokens[j].folded;
      if (folded.length > maxFoldedLength) break;
      if (j === i) continue;
      const size = j - i + 1;
      const bucket = bySize.get(size);
      const run = { text: text.slice(tokens[i].start, tokens[j].end), folded, size };
      if (bucket === undefined) bySize.set(size, [run]);
      else bucket.push(run);
    }
  }
  const runs = [];
  for (let size = 2; size <= tokens.length; size += 1) {
    const bucket = bySize.get(size);
    if (bucket !== undefined) runs.push(...bucket);
  }
  return runs;
}

/** The first listed ending the folded target may drop while four characters remain; null when none does. */
export function targetStem(foldedTarget) {
  for (const ending of STEM_ENDINGS) {
    if (!foldedTarget.endsWith(ending)) continue;
    const stem = foldedTarget.slice(0, -ending.length);
    return codepointCount(stem) >= 4 ? stem : null;
  }
  return null;
}

/**
 * The strongest leak in one clue, or null. Only the hard blocks are here: the whole target as a unit or assembled from
 * consecutive words, the target inside a unit, the target's stem inside a unit, a unit inside the target (from four
 * characters), the short forms, and the named Ei/Rad families. The three folds are tried in order, and every length
 * threshold uses the ß-folded length before the umlaut replacement.
 */
export function findClueLeak(word, clue) {
  const target = foldForSearch(word).replace(LETTERS_ONLY, '');
  if (target === '') return null;
  const units = clueUnits(clue);
  const maxFoldedLength = Math.max(...UMLAUT_FOLDS.map((fold) => fold(target).length));
  const runs = clueTokenRuns(clue, maxFoldedLength);
  const stem = targetStem(target);
  const shortTarget = codepointCount(target) === 3;
  const finding = (kind, unitText, extra = {}) => ({ kind, unitText, targetPart: null, size: null, ...extra });

  for (const fold of UMLAUT_FOLDS) {
    const folded = fold(target);
    const unitsFolded = units.map((unit) => fold(unit.folded));

    for (const [i, unit] of units.entries()) {
      if (unitsFolded[i] === folded) return finding('target', unit.text);
    }
    for (const run of runs) {
      if (fold(run.folded) === folded) return finding('joined', run.text, { size: run.size });
    }
    if (codepointCount(target) >= 4) {
      for (const [i, unit] of units.entries()) {
        if (unitsFolded[i] !== folded && unitsFolded[i].includes(folded)) return finding('in_unit', unit.text);
      }
    }
    if (stem !== null) {
      const foldedStem = fold(stem);
      for (const [i, unit] of units.entries()) {
        if (unitsFolded[i].includes(foldedStem)) return finding('stem', unit.text, { targetPart: foldedStem });
      }
    }
    for (const [i, unit] of units.entries()) {
      if (codepointCount(unit.folded) >= 4 && unitsFolded[i] !== folded && folded.includes(unitsFolded[i])) {
        return finding('unit_in_target', unit.text);
      }
    }
    for (const [i, unit] of units.entries()) {
      const other = unitsFolded[i];
      if (shortTarget && codepointCount(unit.folded) > 3 && STEM_ENDINGS.some((ending) => other === folded + ending)) {
        return finding('short', unit.text);
      }
      if (codepointCount(unit.folded) === 3 && codepointCount(target) > 3 && STEM_ENDINGS.some((ending) => folded === other + ending)) {
        return finding('short_of', unit.text);
      }
      if ((folded === 'ei' && (EI_INFLECTIONS.includes(other) || EI_COMPOUNDS.includes(other)))
        || (other === 'ei' && (EI_INFLECTIONS.includes(folded) || EI_COMPOUNDS.includes(folded)))) {
        return finding('inflection', unit.text);
      }
      if (RAD_STEMS.includes(folded) && radCompound(folded, other)) {
        return finding('compound', unit.text, { targetPart: folded });
      }
      if (RAD_STEMS.includes(other) && radCompound(other, folded)) {
        return finding('compound', unit.text, { targetPart: other });
      }
    }
  }
  return null;
}

/** The one human-readable reason a leak is reported with. */
export function leakReason(word, leak) {
  const w = quote(word);
  const u = quote(leak.unitText);
  switch (leak.kind) {
    case 'target': return `${w} appears in the clue as ${u}`;
    case 'joined': return `${w} is assembled from ${leak.size} consecutive words of the clue (${u})`;
    case 'in_unit': return `${w} appears inside ${u}`;
    case 'unit_in_target': return `${u} from the clue appears inside ${w}`;
    case 'stem': return `${w} matches ${quote(leak.targetPart)} in ${u}`;
    case 'short': return `${w} is the short form of ${u}`;
    case 'short_of': return `${u} is the short form of ${w}`;
    case 'inflection': return `${w} and ${u} are inflections of each other`;
    case 'compound': return `${w} and ${u} share the part ${quote(leak.targetPart)}`;
    default: return `${w} appears in the clue as ${u}`;
  }
}

/**
 * The doubtful rest of one clue, reported but never blocking: a three-letter word inside a longer unit, and a
 * three-letter unit that is itself a card and appears inside the word (a two-letter part like "in" inside "Kind" is not
 * worth a warning).
 */
function clueWarning(word, clue, cardFolds) {
  const target = foldForSearch(word).replace(LETTERS_ONLY, '');
  if (target === '') return null;
  const units = clueUnits(clue);
  if (codepointCount(target) === 3) {
    for (const unit of units) {
      if (codepointCount(unit.folded) > 3 && unit.folded.includes(target)) {
        return { code: 'partial_match', reason: `${quote(word)} is part of ${quote(unit.text)}` };
      }
    }
  }
  for (const unit of units) {
    if (codepointCount(unit.folded) === 3 && cardFolds.has(unit.folded) && target.includes(unit.folded)) {
      return { code: 'notable_subword', reason: `${quote(unit.text)} is itself a card and part of ${quote(word)}` };
    }
  }
  return null;
}

/** The tokens of a clue after the lower-case/ß fold alone: two rows with the same list repeat each other. */
export function clueTokenKey(clue) {
  return (foldForSearch(clue).match(/\p{L}+/gu) ?? []).join(' ');
}

/**
 * The spelling tricks of one clue: two single letters in a row, a prefix that announces the explanation of a letter, and
 * the phrases that name the word's beginning, end or rhyme. "Schreiben" alone is no trick.
 */
export function spellingHint(clue) {
  const folded = foldForSearch(clue);
  const tokens = clueTokens(clue);
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    if (codepointCount(tokens[i].folded) === 1 && codepointCount(tokens[i + 1].folded) === 1) {
      return `the clue writes ${quote(tokens[i].text)} and ${quote(tokens[i + 1].text)} as single letters`;
    }
  }
  for (const prefix of ['buchstab', 'schreibweis', 'rechtschreib', 'grossschreib', 'kleinschreib', 'silb']) {
    if (folded.includes(prefix)) return `the clue talks about spelling (${quote(prefix)})`;
  }
  for (const phrase of ['beginnt mit', 'endet mit', 'reimt sich auf']) {
    if (folded.includes(phrase)) return `the clue spells the answer out (${quote(phrase)})`;
  }
  return null;
}

/**
 * Validate one clue value for one bank word with the same display, leak and spelling-hint rules the sidecar parser
 * applies once a row is joined to its card. Returns { ok, value, errors } with { field, code, reason } entries; `value`
 * is the displayed form when ok. Duplicate-text detection needs the whole file and stays in the callers.
 */
export function checkClueValue(word, clue) {
  const failed = (errors) => ({ ok: false, value: null, errors });
  if (typeof clue !== 'string') {
    return failed([{ field: CLUE_FIELD, code: 'invalid_row', reason: 'the clue must be a string' }]);
  }
  if (!clue.isWellFormed()) {
    return failed([{ field: CLUE_FIELD, code: 'invalid_row', reason: 'the clue contains an unpaired surrogate; expected Unicode scalar values' }]);
  }
  const problems = clueDisplayProblems(clue);
  if (problems.length > 0) {
    return failed(problems.map((problem) => ({ field: CLUE_FIELD, ...problem })));
  }
  const value = foldClueSpaces(clue.normalize('NFC'));
  const errors = [];
  const leak = findClueLeak(word, value);
  if (leak !== null) errors.push({ field: CLUE_FIELD, code: 'target_leak', reason: leakReason(word, leak) });
  const hint = spellingHint(value);
  if (hint !== null) errors.push({ field: CLUE_FIELD, code: 'spelling_hint', reason: hint });
  if (errors.length > 0) return failed(errors);
  return { ok: true, value, errors: [] };
}

/** Why a bank word cannot take part in the clue mode: it must be a spellable word in the search's alphabet. */
function bankWordProblem(word) {
  if (word === '') return 'the word is empty';
  const bad = [...word].find((ch) => !WORD_CHARS.test(ch));
  if (bad !== undefined) {
    return `it contains ${quote(bad)}, which the clue search cannot handle; expected letters, "-", "'" or "’"`;
  }
  return null;
}

/**
 * Validate a clue sidecar against the parsed bank. `bankRows` comes from a successful parseSpellingBank() only; a failed
 * CSV parse is the caller's first error and is never reported here. On any error the returned map holds only the rows
 * that passed every check, so callers must test `ok` before using it. `warningsByWord` carries the same warnings per
 * word (both words of a case pair included), for a caller that shows them next to the row.
 */
export function parseSpellingClues(jsonlText, bankRows) {
  if (typeof jsonlText !== 'string') throw new TypeError('parseSpellingClues: jsonlText must be a string');
  if (!Array.isArray(bankRows)) throw new TypeError('parseSpellingClues: bankRows must be an array');

  const errors = [];
  const warnings = [];
  const warningsByWord = new Map();
  const cluesByWord = new Map();
  const noteWarning = (word, code) => {
    const codes = warningsByWord.get(word);
    if (codes === undefined) warningsByWord.set(word, [code]);
    else if (!codes.includes(code)) codes.push(code);
  };
  const pushError = (source, line, field, code, reason) => errors.push({ source, line, field, code, reason });

  // The bank: one supported card per word, exactly this release's single spelling locale.
  const cards = [];
  const cardByWord = new Map();
  if (bankRows.length === 0) {
    pushError(SOURCE_BANK, 1, ROW_FIELD, 'invalid_row', 'the bank has no cards; a clue file has to explain every card');
  }
  for (const row of bankRows) {
    const line = Number.isInteger(row?.line) ? row.line : 1;
    const language = typeof row?.language === 'string' ? row.language.trim() : '';
    if (language === '' || typeof row?.word !== 'string') {
      pushError(SOURCE_BANK, line, WORD_FIELD, 'invalid_row', 'the bank row has no language or no word');
      continue;
    }
    if (language !== CLUE_LOCALE) {
      pushError(SOURCE_BANK, line, 'language', 'unsupported_locale', `unsupported language ${quote(language)}; the clue mode serves only ${quote(CLUE_LOCALE)}`);
      continue;
    }
    const word = row.word.trim().normalize('NFC');
    if (cardByWord.has(word)) {
      pushError(SOURCE_BANK, line, WORD_FIELD, 'duplicate_word', `duplicate word ${quote(word)} in the bank (first seen on line ${cardByWord.get(word).line})`);
      continue;
    }
    const problem = bankWordProblem(word);
    const card = { word, line, supported: problem === null };
    if (problem !== null) {
      pushError(SOURCE_BANK, line, WORD_FIELD, 'unsupported_word', `unsupported word ${quote(word)}: ${problem}`);
    }
    cardByWord.set(word, card);
    cards.push(card);
  }
  const cardFolds = new Set([...cardByWord.keys()].map((word) => foldForSearch(word).replace(LETTERS_ONLY, '')));

  // The file: its own physical lines, strictly one JSON object each.
  const { lines, errors: structureErrors } = splitClueLines(jsonlText.startsWith(BOM) ? jsonlText.slice(BOM.length) : jsonlText);
  for (const problem of structureErrors) pushError(SOURCE_CLUES, problem.line, problem.field, problem.code, problem.reason);

  const seenWordLines = new Map();
  const firstTokenKeys = new Map();

  for (const { number, text } of lines) {
    const scanned = scanClueRow(text);
    if (!scanned.ok) {
      pushError(SOURCE_CLUES, number, scanned.field, scanned.code, scanned.reason);
      // A row whose word could be read still explains that card: it is not additionally a missing clue.
      if (scanned.word !== null) {
        const readable = scanned.word.trim().normalize('NFC');
        if (!seenWordLines.has(readable)) seenWordLines.set(readable, number);
      }
      continue;
    }

    const word = scanned.word.trim().normalize('NFC');
    if (seenWordLines.has(word)) {
      pushError(SOURCE_CLUES, number, WORD_FIELD, 'duplicate_word', `duplicate word ${quote(word)} in the clue file (first seen on line ${seenWordLines.get(word)})`);
      continue;
    }
    seenWordLines.set(word, number);

    const card = cardByWord.get(word);
    if (card === undefined) {
      pushError(SOURCE_CLUES, number, WORD_FIELD, 'unknown_word', `unknown word ${quote(word)}: the bank has no such card`);
      continue;
    }
    if (!card.supported) {
      pushError(SOURCE_CLUES, number, WORD_FIELD, 'unsupported_word', `unsupported word ${quote(word)}: ${bankWordProblem(word)}`);
      continue;
    }

    const problems = clueDisplayProblems(scanned.clue);
    if (problems.length > 0) {
      for (const problem of problems) pushError(SOURCE_CLUES, number, CLUE_FIELD, problem.code, problem.reason);
      continue;
    }
    const value = foldClueSpaces(scanned.clue.normalize('NFC'));

    const before = errors.length;
    const leak = findClueLeak(word, value);
    if (leak !== null) pushError(SOURCE_CLUES, number, CLUE_FIELD, 'target_leak', leakReason(word, leak));
    const hint = spellingHint(value);
    if (hint !== null) pushError(SOURCE_CLUES, number, CLUE_FIELD, 'spelling_hint', hint);
    const key = clueTokenKey(value);
    if (key !== '') {
      const first = firstTokenKeys.get(key);
      if (first === undefined) firstTokenKeys.set(key, { line: number, word });
      else pushError(SOURCE_CLUES, number, CLUE_FIELD, 'duplicate_clue', `${quote(word)} repeats line ${first.line} (${quote(first.word)})`);
    }

    if (errors.length === before) {
      cluesByWord.set(word, value);
      const warning = clueWarning(word, value, cardFolds);
      if (warning !== null) {
        warnings.push({ source: SOURCE_CLUES, line: number, field: CLUE_FIELD, code: warning.code, reason: warning.reason });
        noteWarning(word, warning.code);
      }
    }
  }

  // A card the file never explains: its own bank line names it.
  for (const card of cards) {
    if (card.supported && !seenWordLines.has(card.word)) {
      pushError(SOURCE_BANK, card.line, WORD_FIELD, 'missing_clue', `no clue for ${quote(card.word)}`);
    }
  }

  // The case pairs, one warning per pair in bank order.
  const caseGroups = new Map();
  for (const card of cards) {
    const key = card.word.toLocaleLowerCase(CLUE_LOCALE);
    const group = caseGroups.get(key);
    if (group === undefined) caseGroups.set(key, [card]);
    else group.push(card);
  }
  for (const group of caseGroups.values()) {
    if (group.length < 2) continue;
    warnings.push({
      source: SOURCE_BANK,
      line: group[0].line,
      field: WORD_FIELD,
      code: 'case_pair',
      reason: `${quote(group[0].word)} and ${quote(group[1].word)} differ only in case`,
    });
    for (const card of group) noteWarning(card.word, 'case_pair');
  }

  return { ok: errors.length === 0, cluesByWord, errors, warnings, warningsByWord };
}

/**
 * One diagnostic as the operator reads it: `clues line 226: clue: target_leak: "Schüler" matches "schul" in "Schule"`,
 * and for a review (`source: 'review'`, no line) `review: stale_review: digest does not match …` without a field.
 */
export function formatClueDiagnostic(diagnostic) {
  if (diagnostic.source === 'review') return `${diagnostic.source}: ${diagnostic.code}: ${diagnostic.reason}`;
  const where = diagnostic.line === null ? diagnostic.source : `${diagnostic.source} line ${diagnostic.line}`;
  return `${where}: ${diagnostic.field}: ${diagnostic.code}: ${diagnostic.reason}`;
}
