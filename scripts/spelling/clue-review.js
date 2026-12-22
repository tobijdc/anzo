// The review of a validated clue sidecar: the snapshot, its hashes and the one static HTML page the operator reviews in.
// Pure functions only — no file reads, no config, no database, no network. scripts/spelling/review-clues.js is the
// command; the later import uses the same hashes and the same schema.
//
// Snapshot: { version: 1, digest, rows: [{ language, word, category, exampleSentence, clue, rowHash }], warnings:
// [{ word, codes: ['case_pair' | 'notable_subword' | 'partial_match'] }] } in bank order and holding parsed, canonical
// fields only — no file paths, no timestamp, no line numbers. A changed spelling, category, sentence or displayed clue
// gives a new row hash; a pure reordering of the rows does not change any hash.
//
//   rowHash = SHA256(UTF8(JSON.stringify([language, word, category, exampleSentence || null, clue])))
//   digest  = SHA256(UTF8(JSON.stringify(sortedRowHashes)))       // default string sort, lower-case hex
//
// `warnings` is display help for the reviewer: it is neither in a row hash nor in the digest. The digest is a review
// digest, not the bank revision of server/src/spelling/revision.js.
//
// Export: { version: 1, digest, approved: [rowHash…], flagged: [{ rowHash, language, word, category, clue, note }] }.
// A row missing from both lists is open. A note belongs to a flagged row; approved rows carry no note in this schema.
import { createHash } from 'node:crypto';

export const REVIEW_VERSION = 1;
/** The `question` a Lavish review prompt is queued with; a new question name means an incompatible page. */
export const REVIEW_QUESTION = 'clue-review-v1';
/** Rows in the DOM at once; the page keeps filtering and the state in memory. */
export const REVIEW_PAGE_SIZE = 50;
export const NOTE_MAX_CHARS = 300;

/** The members an export must carry and may carry; anything else is a wrong schema, never silently ignored. */
export const EXPORT_KEYS = Object.freeze(['version', 'digest', 'approved', 'flagged']);
export const FLAG_KEYS = Object.freeze(['rowHash', 'language', 'word', 'category', 'clue', 'note']);

const HEX64 = /^[0-9a-f]{64}$/u;
const NOT_A_ROW_HASH = 'must be 64 lower-case hex characters';

/** SHA-256 of the UTF-8 bytes of a string, lower-case hex. */
export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The stable hash of one reviewed row. `exampleSentence` may be '' or null; both hash as null, because an empty sentence
 * and no sentence are the same card. Every other field is hashed exactly as parsed.
 */
export function reviewRowHash({ language, word, category, exampleSentence, clue }) {
  for (const [field, value] of Object.entries({ language, word, category, clue })) {
    if (typeof value !== 'string') throw new TypeError(`reviewRowHash: ${field} must be a string`);
  }
  if (exampleSentence !== undefined && exampleSentence !== null && typeof exampleSentence !== 'string') {
    throw new TypeError('reviewRowHash: exampleSentence must be a string, null or undefined');
  }
  return sha256Hex(JSON.stringify([language, word, category, exampleSentence || null, clue]));
}

/** The digest over a set of row hashes: default string sort first, so the row order of the bank never matters. */
export function reviewDigest(rowHashes) {
  if (!Array.isArray(rowHashes)) throw new TypeError('reviewDigest: rowHashes must be an array');
  for (const hash of rowHashes) {
    if (!HEX64.test(hash)) throw new TypeError(`reviewDigest: ${JSON.stringify(hash)} is not a row hash`);
  }
  return sha256Hex(JSON.stringify([...rowHashes].sort()));
}

/**
 * Build the snapshot from parsed bank rows, the validated clue map and the validator's per-word warnings. The caller has
 * already tested that both parses are ok; a missing clue is a programming error here, not a diagnostic.
 */
export function buildSnapshot(bankRows, cluesByWord, warningsByWord = new Map()) {
  if (!Array.isArray(bankRows)) throw new TypeError('buildSnapshot: bankRows must be an array');
  if (!(cluesByWord instanceof Map)) throw new TypeError('buildSnapshot: cluesByWord must be a Map');

  const rows = bankRows.map((row) => {
    const clue = cluesByWord.get(row.word);
    if (typeof clue !== 'string') throw new Error(`buildSnapshot: no usable clue for ${JSON.stringify(row.word)}`);
    const canonical = {
      language: row.language,
      word: row.word,
      category: row.category,
      exampleSentence: row.example_sentence,
      clue,
    };
    return { ...canonical, rowHash: reviewRowHash(canonical) };
  });

  const warnings = rows
    .map((row) => ({ word: row.word, codes: [...(warningsByWord.get(row.word) ?? [])] }))
    .filter((entry) => entry.codes.length > 0);

  return { version: REVIEW_VERSION, digest: reviewDigest(rows.map((row) => row.rowHash)), rows, warnings };
}

const quote = (value) => JSON.stringify(value);
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const violation = (field, code, reason) => ({ source: 'review', line: null, field, code, reason });

function hasDuplicateObjectMembers(text) {
  let index = 0;
  const whitespace = () => { while (/\s/u.test(text[index] ?? '')) index += 1; };
  const stringEnd = () => {
    index += 1;
    while (index < text.length) {
      if (text[index] === '\\') index += 2;
      else if (text[index++] === '"') return;
    }
  };
  const value = () => {
    whitespace();
    if (text[index] === '"') { stringEnd(); return false; }
    if (text[index] === '[') {
      index += 1;
      whitespace();
      while (text[index] !== ']') {
        if (value()) return true;
        whitespace();
        if (text[index] === ',') { index += 1; whitespace(); }
      }
      index += 1;
      return false;
    }
    if (text[index] === '{') {
      index += 1;
      whitespace();
      const keys = new Set();
      while (text[index] !== '}') {
        const start = index;
        stringEnd();
        const key = JSON.parse(text.slice(start, index));
        if (keys.has(key)) return true;
        keys.add(key);
        whitespace();
        index += 1;
        if (value()) return true;
        whitespace();
        if (text[index] === ',') { index += 1; whitespace(); }
      }
      index += 1;
      return false;
    }
    while (index < text.length && text[index] !== ',' && text[index] !== '}' && text[index] !== ']'
      && !/\s/u.test(text[index])) index += 1;
    return false;
  };
  return value();
}

/**
 * Read one exported review state and check its exact schema. Returns { ok, violations, value }; a violation is
 * { source: 'review', line: null, field, code: 'invalid_schema', reason }. This never compares against a snapshot.
 */
export function parseReviewExport(text) {
  if (typeof text !== 'string') throw new TypeError('parseReviewExport: text must be a string');
  const violations = [];
  const fail = (field, reason) => violations.push(violation(field, 'invalid_schema', reason));

  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    fail('file', `not valid JSON: ${err.message}`);
    return { ok: false, violations, value: null };
  }
  if (!isPlainObject(value)) {
    fail('file', 'the export must be one JSON object');
    return { ok: false, violations, value: null };
  }
  if (hasDuplicateObjectMembers(text)) {
    fail('file', 'duplicate object member(s) are not allowed');
    return { ok: false, violations, value: null };
  }

  const missing = EXPORT_KEYS.filter((key) => !(key in value));
  const extra = Object.keys(value).filter((key) => !EXPORT_KEYS.includes(key));
  if (missing.length > 0) fail('file', `missing member(s) ${missing.map(quote).join(', ')}; expected ${EXPORT_KEYS.join(', ')}`);
  if (extra.length > 0) fail('file', `unknown member(s) ${extra.map(quote).join(', ')}; expected exactly ${EXPORT_KEYS.join(', ')}`);

  if (value.version !== REVIEW_VERSION) {
    fail('version', `unsupported version ${quote(value.version)}; expected ${REVIEW_VERSION}`);
  }
  if (typeof value.digest !== 'string' || !HEX64.test(value.digest)) fail('digest', NOT_A_ROW_HASH);

  if (!Array.isArray(value.approved)) {
    fail('approved', 'must be an array of row hashes');
  } else {
    value.approved.forEach((hash, i) => {
      if (typeof hash !== 'string' || !HEX64.test(hash)) fail('approved', `approved[${i}] ${NOT_A_ROW_HASH}`);
    });
  }

  if (!Array.isArray(value.flagged)) {
    fail('flagged', 'must be an array of flagged rows');
  } else {
    value.flagged.forEach((entry, i) => {
      if (!isPlainObject(entry)) {
        fail('flagged', `flagged[${i}] must be an object with ${FLAG_KEYS.join(', ')}`);
        return;
      }
      const absent = FLAG_KEYS.filter((key) => !(key in entry));
      const unknown = Object.keys(entry).filter((key) => !FLAG_KEYS.includes(key));
      if (absent.length > 0) fail('flagged', `flagged[${i}] misses ${absent.map(quote).join(', ')}`);
      if (unknown.length > 0) fail('flagged', `flagged[${i}] has unknown member(s) ${unknown.map(quote).join(', ')}`);
      for (const key of FLAG_KEYS) {
        if (!(key in entry)) continue;
        if (typeof entry[key] !== 'string') {
          fail('flagged', `flagged[${i}].${key} must be a string`);
          continue;
        }
        if (key === 'rowHash' && !HEX64.test(entry[key])) fail('flagged', `flagged[${i}].rowHash ${NOT_A_ROW_HASH}`);
        if (key === 'note' && [...entry[key]].length > NOTE_MAX_CHARS) {
          fail('flagged', `flagged[${i}].note is longer than ${NOTE_MAX_CHARS} characters`);
        }
      }
    });
  }

  return { ok: violations.length === 0, violations, value };
}

/**
 * Check one export against the freshly built snapshot: the exact schema, this digest, every current row hash exactly
 * once in `approved`, no other hash, and an empty `flagged` list. Returns { ok, violations, value } where every violation
 * is one diagnostic line: stale_review, incomplete_review, unknown_row, duplicate_row or flagged_rows.
 */
export function verifyReviewExport(snapshot, text) {
  const parsed = parseReviewExport(text);
  if (!parsed.ok) return parsed;
  const violations = [];
  const { value } = parsed;

  if (value.digest !== snapshot.digest) {
    violations.push(violation('digest', 'stale_review',
      `digest ${value.digest} does not match the validated bank and clues (${snapshot.digest})`));
  }

  const byHash = new Map(snapshot.rows.map((row) => [row.rowHash, row]));
  const approved = new Set();
  for (const hash of value.approved) {
    const row = byHash.get(hash);
    if (row === undefined) {
      violations.push(violation('approved', 'unknown_row', `row hash ${hash} is not a row of this review`));
      continue;
    }
    if (approved.has(hash)) {
      violations.push(violation('approved', 'duplicate_row', `row hash ${hash} (${quote(row.word)}) is approved more than once`));
      continue;
    }
    approved.add(hash);
  }

  const missing = snapshot.rows.filter((row) => !approved.has(row.rowHash));
  if (missing.length > 0) {
    const first = missing.slice(0, 3).map((row) => quote(row.word)).join(', ');
    violations.push(violation('approved', 'incomplete_review',
      `${missing.length} of ${snapshot.rows.length} row(s) are not approved; first open: ${first}${missing.length > 3 ? ', …' : ''}`));
  }

  if (value.flagged.length > 0) {
    const words = value.flagged.slice(0, 3).map((entry) => quote(entry.word)).join(', ');
    violations.push(violation('flagged', 'flagged_rows',
      `${value.flagged.length} row(s) are marked for revision: ${words}${value.flagged.length > 3 ? ', …' : ''}`));
  }

  return { ok: violations.length === 0, violations, value };
}

const PAGE_STYLE = `
  *, *::before, *::after { box-sizing: border-box; }
  :root {
    color-scheme: light;
    --bg: #f4f6fb;
    --surface: #ffffff;
    --surface-2: #eef1f8;
    --text: #1d2340;
    --text-muted: #5e6687;
    --border: #dde2ee;
    --accent: #1e74d5;
    --accent-dark: #1255a5;
    --accent-soft: #dcebff;
    --success: #22a95b;
    --success-soft: #dcf6e6;
    --success-text: #157a40;
    --error: #ff6b61;
    --error-soft: #ffe4e1;
    --error-text: #c0392f;
    --warning: #8a5b00;
    --warning-soft: #fff1cc;
    --on-accent: #ffffff;
    --radius: 16px;
    --radius-sm: 10px;
    --shadow: 0 4px 0 rgba(29, 35, 64, 0.12);
    --font: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --bg: #11141d;
      --surface: #1b2030;
      --surface-2: #252b3e;
      --text: #e9ecf6;
      --text-muted: #a6aecb;
      --border: #363e57;
      --accent-soft: #1c3354;
      --success-soft: #163826;
      --success-text: #6ad99a;
      --error-soft: #45201d;
      --error-text: #ff8f86;
      --warning: #f5c35a;
      --warning-soft: #3d3014;
      --shadow: 0 4px 0 rgba(0, 0, 0, 0.45);
    }
  }
  html { background: var(--bg); }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--font); font-size: 16px; line-height: 1.45; }
  .page { max-width: 1180px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 1.75rem; margin: 0 0 4px; }
  .lead { margin: 0; color: var(--text-muted); max-width: 70ch; }
  .top { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; justify-content: space-between; margin-bottom: 12px; }
  .digest { margin: 0; font-size: 0.85rem; color: var(--text-muted); max-width: 44ch; }
  .digest code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; color: var(--text); }
  .message { min-height: 1.5em; margin: 8px 0 12px; color: var(--text-muted); }
  .tools-row { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
  button {
    font: inherit; min-height: 44px; padding: 10px 16px; cursor: pointer;
    color: var(--text); background: var(--surface);
    border: 1px solid var(--border); border-radius: var(--radius-sm);
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent-dark); color: var(--on-accent); }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
  .file {
    position: relative; display: inline-flex; align-items: center; min-height: 44px; padding: 10px 16px;
    border: 1px dashed var(--border); border-radius: var(--radius-sm); background: var(--surface); cursor: pointer;
  }
  .file:hover { border-color: var(--accent); }
  .file input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
  .filters { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); margin: 16px 0 8px; }
  .filters label { display: flex; flex-direction: column; gap: 4px; font-size: 0.85rem; color: var(--text-muted); }
  .filters input, .filters select, .note {
    font: inherit; color: var(--text); background: var(--surface);
    border: 1px solid var(--border); border-radius: var(--radius-sm);
    padding: 8px 10px; min-height: 44px; width: 100%;
  }
  .counts { color: var(--text-muted); margin: 8px 0; font-variant-numeric: tabular-nums; }
  .review {
    width: 100%; border-collapse: separate; border-spacing: 0;
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden;
  }
  .review th {
    text-align: left; font-size: 0.78rem; letter-spacing: 0.04em; text-transform: uppercase;
    color: var(--text-muted); padding: 10px 12px; border-bottom: 1px solid var(--border); background: var(--surface-2);
  }
  .review td { padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
  .review tbody tr:last-child td { border-bottom: 0; }
  .review tbody tr { background: var(--surface); }
  .review tbody tr:focus-visible { outline: 3px solid var(--accent); outline-offset: -3px; }
  .row.approved td:first-child { box-shadow: inset 4px 0 0 var(--success); }
  .row.revision td:first-child { box-shadow: inset 4px 0 0 var(--error); }
  .row.open td:first-child { box-shadow: inset 4px 0 0 var(--border); }
  .word-text { font-weight: 700; }
  .chip {
    display: inline-block; margin-left: 6px; padding: 1px 8px; border-radius: 999px;
    background: var(--warning-soft); color: var(--warning); font-size: 0.75rem; white-space: nowrap;
  }
  .status { display: flex; flex-direction: column; gap: 2px; }
  .status-option { display: flex; gap: 8px; align-items: center; font-size: 0.9rem; }
  .status-option input { width: 18px; height: 18px; margin: 0; accent-color: var(--accent); }
  .note { min-width: 160px; }
  .clue { max-width: 36ch; }
  .empty { text-align: center; color: var(--text-muted); padding: 32px 12px; }
  .pager { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: center; margin: 16px 0; }
  .pager span { color: var(--text-muted); }
  .help { margin-top: 24px; color: var(--text-muted); font-size: 0.9rem; }
  .help h2 { font-size: 1rem; color: var(--text); }
  .help ul { padding-left: 20px; }
  kbd {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85em;
    border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 6px;
    padding: 0 5px; background: var(--surface); color: var(--text);
  }
  .fallback { margin-top: 12px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
  .fallback p { margin: 0 0 8px; }
  .fallback textarea {
    width: 100%; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.8rem;
    color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 8px;
  }
  .fallback button { margin-top: 8px; }
  .sr-only {
    position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
    clip: rect(0 0 0 0); white-space: nowrap; border: 0;
  }
  .no-sentence .col-sentence { display: none; }
  @media (max-width: 720px) {
    .page { padding: 16px 12px 48px; }
    .review, .review tbody, .review tr, .review td { display: block; width: 100%; }
    .review thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
    .review { border: 0; background: transparent; border-radius: 0; overflow: visible; }
    .review tbody tr {
      border: 1px solid var(--border); border-radius: var(--radius);
      padding: 10px 14px; margin-bottom: 12px; background: var(--surface);
    }
    .review td { border: 0; padding: 6px 0; }
    .review td::before {
      content: attr(data-label); display: block; font-size: 0.72rem; letter-spacing: 0.04em;
      text-transform: uppercase; color: var(--text-muted);
    }
    .review td.status-cell, .review td.note-cell { border-top: 1px solid var(--border); margin-top: 6px; padding-top: 8px; }
    .status { flex-direction: row; flex-wrap: wrap; gap: 8px 16px; }
    .clue { max-width: none; }
    .row.approved td:first-child, .row.revision td:first-child, .row.open td:first-child { box-shadow: none; }
    .row.approved { border-left: 4px solid var(--success); }
    .row.revision { border-left: 4px solid var(--error); }
    .no-sentence .col-sentence { display: none; }
  }
`;

const PAGE_SCRIPT = `
(function () {
  'use strict';
  var PAGE_SIZE = 0;
  var NOTE_MAX = 0;
  var CACHE_VERSION = 1;
  var CACHE_PREFIX = 'anzo.clue-review.';
  var STATUS_ORDER = ['open', 'approved', 'revision'];
  var STATUS_LABEL = { open: 'offen', approved: 'freigegeben', revision: 'überarbeiten' };
  var OPTION_LABEL = { open: 'Offen', approved: 'Freigegeben', revision: 'Überarbeiten' };
  var CODE_LABEL = {
    case_pair: 'Case-Paar',
    notable_subword: 'auffälliges Teilwort',
    partial_match: 'Teilwort im Tipp'
  };

  var data = JSON.parse(document.getElementById('snapshot').textContent);
  var rows = data.rows;
  var byHash = new Map();
  rows.forEach(function (row) { byHash.set(row.rowHash, row); });
  var warnings = new Map();
  (data.warnings || []).forEach(function (entry) { warnings.set(entry.word, entry.codes); });

  var state = new Map();
  var filter = { query: '', category: '', status: '', code: '' };
  var page = 0;
  var focusInfo = null;
  var saveTimer = null;
  var messageTimer = null;

  var digestEl = document.getElementById('digest');
  var messageEl = document.getElementById('message');
  var countsEl = document.getElementById('counts');
  var searchEl = document.getElementById('search');
  var tableEl = document.getElementById('table');
  var bodyEl = document.getElementById('rows');
  var pageEl = document.getElementById('page');
  var prevEl = document.getElementById('prev');
  var nextEl = document.getElementById('next');
  var categoryEl = document.getElementById('filter-category');
  var statusEl = document.getElementById('filter-status');
  var codeEl = document.getElementById('filter-code');
  var exportEl = document.getElementById('export');
  var loadEl = document.getElementById('load');
  var previousEl = document.getElementById('previous');
  var nextOpenEl = document.getElementById('next-open');
  var fallbackEl = document.getElementById('fallback');
  var toolsEl = document.getElementById('tools');

  function say(text) {
    messageEl.textContent = text;
    if (messageTimer) clearTimeout(messageTimer);
    messageTimer = setTimeout(function () { messageEl.textContent = ''; }, 15000);
  }

  function stateOf(hash) {
    var entry = state.get(hash);
    if (!entry) { entry = { status: 'open', note: '' }; state.set(hash, entry); }
    return entry;
  }

  function indexIn(list, hash) {
    for (var i = 0; i < list.length; i += 1) if (list[i].rowHash === hash) return i;
    return -1;
  }

  function isFiltered() {
    return filter.query !== '' || filter.category !== '' || filter.status !== '' || filter.code !== '';
  }

  function visible() {
    var query = filter.query.trim().toLocaleLowerCase('de-AT');
    return rows.filter(function (row) {
      if (filter.category !== '' && row.category !== filter.category) return false;
      if (filter.status !== '' && stateOf(row.rowHash).status !== filter.status) return false;
      if (filter.code !== '') {
        var codes = warnings.get(row.word) || [];
        if (codes.indexOf(filter.code) < 0) return false;
      }
      if (query !== '') {
        var hay = (row.word + ' ' + row.clue).toLocaleLowerCase('de-AT');
        if (hay.indexOf(query) < 0) return false;
      }
      return true;
    });
  }

  function counts() {
    var out = { open: 0, approved: 0, revision: 0 };
    rows.forEach(function (row) { out[stateOf(row.rowHash).status] += 1; });
    return out;
  }

  function renderCounts(list) {
    var c = counts();
    var text = 'Gesamt ' + rows.length + ' · freigegeben ' + c.approved + ' · überarbeiten ' + c.revision
      + ' · offen ' + c.open;
    if (isFiltered()) text += ' · Auswahl ' + list.length;
    countsEl.textContent = text;
  }

  function textCell(label, text, className, emptyText) {
    var td = document.createElement('td');
    td.dataset.label = label;
    if (className) td.className = className;
    var span = document.createElement('span');
    span.textContent = text === '' ? (emptyText || '') : text;
    td.appendChild(span);
    return td;
  }

  function wordCell(row) {
    var td = document.createElement('td');
    td.dataset.label = 'Wort';
    var word = document.createElement('span');
    word.className = 'word-text';
    word.textContent = row.word;
    td.appendChild(word);
    (warnings.get(row.word) || []).forEach(function (code) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = CODE_LABEL[code] || code;
      chip.title = code;
      td.appendChild(chip);
    });
    return td;
  }

  function statusCell(row, entry) {
    var td = document.createElement('td');
    td.dataset.label = 'Status';
    td.className = 'status-cell';
    var group = document.createElement('div');
    group.className = 'status';
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', 'Status für ' + row.word);
    STATUS_ORDER.forEach(function (value) {
      var label = document.createElement('label');
      label.className = 'status-option';
      var input = document.createElement('input');
      input.type = 'radio';
      input.name = 'status-' + row.rowHash;
      input.value = value;
      input.checked = entry.status === value;
      input.addEventListener('change', function () {
        if (input.checked) setStatus(row.rowHash, value);
      });
      var text = document.createElement('span');
      text.textContent = OPTION_LABEL[value];
      label.appendChild(input);
      label.appendChild(text);
      group.appendChild(label);
    });
    td.appendChild(group);
    return td;
  }

  function noteCell(row, entry) {
    var td = document.createElement('td');
    td.dataset.label = 'Notiz';
    td.className = 'note-cell';
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'note';
    input.maxLength = NOTE_MAX;
    input.value = entry.note;
    input.placeholder = 'höchstens ' + NOTE_MAX + ' Zeichen';
    input.setAttribute('aria-label', 'Notiz zu ' + row.word);
    input.addEventListener('input', function () { setNote(row.rowHash, input.value); });
    td.appendChild(input);
    return td;
  }

  function buildRow(row) {
    var entry = stateOf(row.rowHash);
    var tr = document.createElement('tr');
    tr.dataset.hash = row.rowHash;
    tr.className = 'row ' + entry.status;
    tr.tabIndex = 0;
    tr.appendChild(wordCell(row));
    tr.appendChild(textCell('Tipp', row.clue, 'clue'));
    tr.appendChild(textCell('Klasse', row.category, 'category'));
    tr.appendChild(textCell('Satz', row.exampleSentence, 'sentence col-sentence', '—'));
    tr.appendChild(statusCell(row, entry));
    tr.appendChild(noteCell(row, entry));
    return tr;
  }

  function restoreFocus() {
    if (!focusInfo) return;
    var tr = bodyEl.querySelector('tr[data-hash="' + focusInfo.hash + '"]');
    if (!tr) return;
    var target = tr;
    if (focusInfo.kind === 'note') {
      target = tr.querySelector('input.note');
    } else if (focusInfo.kind.indexOf('radio:') === 0) {
      target = tr.querySelector('input[type="radio"][value="' + focusInfo.kind.slice(6) + '"]');
    }
    if (target) target.focus({ preventScroll: true });
  }

  function render() {
    var hadTableFocus = tableEl.contains(document.activeElement);
    var list = visible();
    var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (page > pages - 1) page = pages - 1;
    if (page < 0) page = 0;
    var slice = list.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

    bodyEl.textContent = '';
    slice.forEach(function (row) { bodyEl.appendChild(buildRow(row)); });
    if (slice.length === 0) {
      var empty = document.createElement('tr');
      var cell = document.createElement('td');
      cell.colSpan = 6;
      cell.className = 'empty';
      cell.textContent = rows.length === 0 ? 'Der Snapshot enthält keine Zeile.' : 'Keine Zeile passt zu Suche und Filtern.';
      empty.appendChild(cell);
      bodyEl.appendChild(empty);
    }

    pageEl.textContent = 'Seite ' + (page + 1) + ' von ' + pages + ' · ' + list.length + ' Zeile(n)';
    prevEl.disabled = page === 0;
    nextEl.disabled = page >= pages - 1;
    renderCounts(list);
    if (hadTableFocus) restoreFocus();
  }

  function setStatus(hash, status) {
    var entry = stateOf(hash);
    if (entry.status === status) return;
    entry.status = status;
    focusInfo = focusInfo && focusInfo.hash === hash ? { hash: hash, kind: 'radio:' + status } : focusInfo;
    scheduleSave();
    render();
  }

  function setNote(hash, note) {
    var entry = stateOf(hash);
    var value = note.slice(0, NOTE_MAX);
    if (entry.note === value) return;
    entry.note = value;
    scheduleSave();
    renderCounts(visible());
  }

  function cacheKey() { return CACHE_PREFIX + data.digest; }

  function loadCache() {
    try {
      var raw = window.localStorage.getItem(cacheKey());
      if (!raw) return 0;
      var saved = JSON.parse(raw);
      if (!saved || saved.version !== CACHE_VERSION || saved.digest !== data.digest) return 0;
      var entries = saved.entries;
      if (!entries || typeof entries !== 'object') return 0;
      var used = 0;
      Object.keys(entries).forEach(function (hash) {
        if (!byHash.has(hash)) return;
        var stored = entries[hash];
        if (!stored || STATUS_ORDER.indexOf(stored.status) < 0) return;
        state.set(hash, {
          status: stored.status,
          note: typeof stored.note === 'string' ? stored.note.slice(0, NOTE_MAX) : ''
        });
        used += 1;
      });
      return used;
    } catch (err) {
      return 0;
    }
  }

  function saveCache() {
    try {
      var entries = {};
      state.forEach(function (entry, hash) {
        if (entry.status === 'open' && entry.note === '') return;
        entries[hash] = { status: entry.status, note: entry.note };
      });
      window.localStorage.setItem(cacheKey(), JSON.stringify({
        version: CACHE_VERSION,
        digest: data.digest,
        entries: entries
      }));
    } catch (err) {
      /* a blocked or full store is no failure: the export is the record */
    }
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { saveTimer = null; saveCache(); }, 300);
  }

  function focusRow(hash) {
    var list = visible();
    var index = indexIn(list, hash);
    if (index < 0) return;
    page = Math.floor(index / PAGE_SIZE);
    focusInfo = { hash: hash, kind: 'row' };
    render();
    var tr = bodyEl.querySelector('tr[data-hash="' + hash + '"]');
    if (tr) tr.focus();
  }

  function moveFocus(delta) {
    var list = visible();
    if (list.length === 0) return;
    var index = focusInfo ? indexIn(list, focusInfo.hash) : -1;
    if (index < 0) index = delta > 0 ? page * PAGE_SIZE - 1 : page * PAGE_SIZE + PAGE_SIZE;
    var target = index + delta;
    if (target < 0) target = 0;
    if (target > list.length - 1) target = list.length - 1;
    focusRow(list[target].rowHash);
  }

  function nextOpen() {
    var list = visible();
    if (list.length === 0) { say('Keine Zeile in der aktuellen Auswahl.'); return; }
    var from = focusInfo ? indexIn(list, focusInfo.hash) : -1;
    var order = [];
    var i;
    for (i = from + 1; i < list.length; i += 1) order.push(list[i]);
    for (i = 0; i <= from && i < list.length; i += 1) order.push(list[i]);
    for (i = 0; i < order.length; i += 1) {
      if (stateOf(order[i].rowHash).status === 'open') { focusRow(order[i].rowHash); return; }
    }
    say('In der aktuellen Auswahl ist keine offene Zeile mehr.');
  }

  function currentExport() {
    var approved = [];
    var flagged = [];
    rows.forEach(function (row) {
      var entry = stateOf(row.rowHash);
      if (entry.status === 'approved') {
        approved.push(row.rowHash);
      } else if (entry.status === 'revision') {
        flagged.push({
          rowHash: row.rowHash,
          language: row.language,
          word: row.word,
          category: row.category,
          clue: row.clue,
          note: entry.note
        });
      }
    });
    return { version: 1, digest: data.digest, approved: approved, flagged: flagged };
  }

  function download(name, text) {
    try {
      if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
      var url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      var link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
      return true;
    } catch (err) {
      return false;
    }
  }

  function showFallback(text) {
    fallbackEl.textContent = '';
    var note = document.createElement('p');
    note.textContent = 'Der Download wurde blockiert. Das vollständige JSON steht hier zum Kopieren:';
    var area = document.createElement('textarea');
    area.readOnly = true;
    area.rows = 10;
    area.value = text;
    area.setAttribute('aria-label', 'JSON des Freigabestands');
    var select = document.createElement('button');
    select.type = 'button';
    select.textContent = 'JSON auswählen';
    select.addEventListener('click', function () { area.focus(); area.select(); });
    fallbackEl.appendChild(note);
    fallbackEl.appendChild(area);
    fallbackEl.appendChild(select);
    fallbackEl.hidden = false;
  }

  function queueForLavish(exp) {
    var queue = window.lavish && window.lavish.queuePrompt;
    if (typeof queue !== 'function') return false;
    try {
      var text = 'Freigabestand clue-review-' + data.digest + '.json: ' + exp.approved.length + ' freigegeben, '
        + exp.flagged.length + ' zu überarbeiten. Bitte prüfen.';
      var pending = queue(text, {
        tag: 'choice',
        text: text,
        element: toolsEl,
        data: {
          question: 'clue-review-v1',
          digest: data.digest,
          approvedCount: exp.approved.length,
          flaggedCount: exp.flagged.length
        }
      });
      if (pending && typeof pending.catch === 'function') pending.catch(function () {});
      return true;
    } catch (err) {
      return false;
    }
  }
  function applyImport(text, name) {
    var parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      say('„' + name + '“ ist kein gültiges JSON.');
      return;
    }
    if (!parsed || parsed.version !== 1 || typeof parsed.digest !== 'string'
      || !Array.isArray(parsed.approved) || !Array.isArray(parsed.flagged)) {
      say('„' + name + '“ hat nicht das Schema eines Freigabestands (version 1).');
      return;
    }
    var imported = new Map();
    parsed.approved.forEach(function (hash) {
      if (typeof hash === 'string') imported.set(hash, { status: 'approved', note: '' });
    });
    parsed.flagged.forEach(function (entry) {
      if (!entry || typeof entry.rowHash !== 'string') return;
      imported.set(entry.rowHash, {
        status: 'revision',
        note: typeof entry.note === 'string' ? entry.note.slice(0, NOTE_MAX) : ''
      });
    });
    var carried = 0;
    rows.forEach(function (row) {
      var previous = imported.get(row.rowHash);
      if (previous) { state.set(row.rowHash, previous); carried += 1; }
      else state.set(row.rowHash, { status: 'open', note: '' });
    });
    var unused = imported.size - carried;
    var message = 'Stand aus „' + name + '“ übernommen: ' + carried + ' Zeile(n) mit gleichem Hash';
    if (parsed.digest !== data.digest) message += ' (anderer Digest als dieser Snapshot; nur gleiche Hashes zählen)';
    if (unused > 0) message += ', ' + unused + ' Eintrag/Einträge ohne Gegenstück ignoriert';
    message += ', ' + (rows.length - carried) + ' Zeile(n) offen.';
    saveCache();
    render();
    say(message);
  }

  function fillSelect(select, values, labelOf, allLabel) {
    var all = document.createElement('option');
    all.value = '';
    all.textContent = allLabel;
    select.appendChild(all);
    values.forEach(function (value) {
      var option = document.createElement('option');
      option.value = value;
      option.textContent = labelOf(value);
      select.appendChild(option);
    });
  }

  tableEl.addEventListener('focusin', function (event) {
    var tr = event.target.closest ? event.target.closest('tr[data-hash]') : null;
    if (!tr) return;
    var kind = 'row';
    if (event.target.tagName === 'INPUT') {
      kind = event.target.type === 'radio' ? 'radio:' + event.target.value : 'note';
    }
    focusInfo = { hash: tr.dataset.hash, kind: kind };
  });

  prevEl.addEventListener('click', function () {
    if (page > 0) { page -= 1; focusInfo = null; render(); }
  });
  nextEl.addEventListener('click', function () {
    page += 1; focusInfo = null; render();
  });
  nextOpenEl.addEventListener('click', nextOpen);

  searchEl.addEventListener('input', function () { filter.query = searchEl.value; page = 0; render(); });
  categoryEl.addEventListener('change', function () { filter.category = categoryEl.value; page = 0; render(); });
  statusEl.addEventListener('change', function () { filter.status = statusEl.value; page = 0; render(); });
  codeEl.addEventListener('change', function () { filter.code = codeEl.value; page = 0; render(); });

  exportEl.addEventListener('click', function () {
    var exp = currentExport();
    var text = JSON.stringify(exp);
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    saveCache();
    var saved = download('clue-review-' + data.digest + '.json', text);
    var queued = queueForLavish(exp);
    if (!saved) showFallback(text);
    var open = rows.length - exp.approved.length - exp.flagged.length;
    var message = (saved
      ? 'Stand exportiert als clue-review-' + data.digest + '.json'
      : 'Download blockiert; das JSON steht unten zum Kopieren')
      + ': ' + exp.approved.length + ' freigegeben, ' + exp.flagged.length + ' zu überarbeiten, ' + open + ' offen.';
    if (queued) message += ' Der Stand wurde zusätzlich für Lavish eingereiht (nicht gesendet).';
    say(message);
  });

  function wireImport(input) {
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        applyImport(String(reader.result), file.name);
        input.value = '';
      };
      reader.onerror = function () {
        say('„' + file.name + '“ konnte nicht gelesen werden.');
        input.value = '';
      };
      reader.readAsText(file, 'utf-8');
    });
  }

  wireImport(loadEl);
  wireImport(previousEl);
  toolsEl.addEventListener('submit', function (event) { event.preventDefault(); });

  document.addEventListener('keydown', function (event) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    var target = event.target;
    var tag = target && target.tagName;
    var inControl = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON';
    if (event.key === '/' && !inControl) {
      event.preventDefault();
      searchEl.focus();
      return;
    }
    if (event.key === 'Escape' && target === searchEl) {
      searchEl.value = '';
      filter.query = '';
      page = 0;
      render();
      return;
    }
    if (inControl) return;
    if (event.key === 'n' || event.key === 'N') {
      event.preventDefault();
      nextOpen();
      return;
    }
    if (event.key === 'j' || event.key === 'ArrowDown' || event.key === 'k' || event.key === 'ArrowUp') {
      var tr = target && target.closest ? target.closest('tr[data-hash]') : null;
      if (!tr) return;
      event.preventDefault();
      moveFocus(event.key === 'j' || event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === '1' || event.key === '2' || event.key === '3') {
      var row = target && target.closest ? target.closest('tr[data-hash]') : null;
      if (!row) return;
      event.preventDefault();
      setStatus(row.dataset.hash, STATUS_ORDER[Number(event.key) - 1]);
    }
  });

  var categories = [];
  var codes = [];
  rows.forEach(function (row) {
    if (categories.indexOf(row.category) < 0) categories.push(row.category);
  });
  (data.warnings || []).forEach(function (entry) {
    entry.codes.forEach(function (code) {
      if (codes.indexOf(code) < 0) codes.push(code);
    });
  });
  fillSelect(categoryEl, categories, function (value) { return value; }, 'Alle Klassen');
  fillSelect(codeEl, codes, function (value) { return CODE_LABEL[value] || value; }, 'Alle Auffälligkeiten');

  digestEl.textContent = data.digest;
  var restored = loadCache();
  render();
  if (restored > 0) say('Zwischenstand aus dem Browser übernommen: ' + restored + ' Zeile(n).');
  window.addEventListener('pagehide', function () { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } saveCache(); });
})();
`;

/**
 * One self-contained HTML page for the snapshot: no network, no CDN, no audio, no fetch. The snapshot travels as
 * `<script type="application/json" id="snapshot">`, every `<` of the JSON escaped to `\u003c`, and the page reads it with
 * `textContent` + `JSON.parse` — no data ever reaches markup as HTML.
 */
export function buildReviewHtml(snapshot) {
  if (!snapshot || snapshot.version !== REVIEW_VERSION || !Array.isArray(snapshot.rows)) {
    throw new TypeError('buildReviewHtml: expected a review snapshot');
  }
  const hasSentence = snapshot.rows.some((row) => row.exampleSentence !== '' && row.exampleSentence !== null);
  const embedded = JSON.stringify(snapshot).replace(/</gu, '\\u003c');
  const script = PAGE_SCRIPT
    .replace('var PAGE_SIZE = 0;', `var PAGE_SIZE = ${REVIEW_PAGE_SIZE};`)
    .replace('var NOTE_MAX = 0;', `var NOTE_MAX = ${NOTE_MAX_CHARS};`);
  const count = snapshot.rows.length;
  return `<!DOCTYPE html>
<html lang="de-AT">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Tipp-Review · ${count} Zeile(n)</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="page">
<header class="top">
  <div>
    <h1>Tipp-Review</h1>
    <p class="lead">Jede Zeile wird einzeln entschieden. Der Status hängt am Zeilen-Hash: eine geänderte Zeile beginnt
      wieder offen, eine reine Umordnung ändert nichts. Es gibt keine Massenfreigabe.</p>
  </div>
  <p class="digest">Review-Digest <code id="digest"></code></p>
</header>

<main>
<p class="message" id="message" role="status" aria-live="polite"></p>

<form id="tools" aria-label="Werkzeuge">
  <div class="tools-row">
    <button type="button" id="export" class="primary">Stand exportieren</button>
    <label class="file">Stand laden<input type="file" id="load" accept=".json,application/json"></label>
    <label class="file">Vorigen Stand übernehmen<input type="file" id="previous" accept=".json,application/json"></label>
    <button type="button" id="next-open">Nächste offene Zeile</button>
  </div>
  <div class="fallback" id="fallback" hidden></div>
</form>

<section class="filters" aria-label="Suche und Filter">
  <label>Suche<input type="search" id="search" placeholder="Wort oder Tipp" autocomplete="off"></label>
  <label>Klasse<select id="filter-category"></select></label>
  <label>Status<select id="filter-status">
    <option value="">Alle</option>
    <option value="open">offen</option>
    <option value="approved">freigegeben</option>
    <option value="revision">überarbeiten</option>
  </select></label>
  <label>Auffälligkeit<select id="filter-code"></select></label>
</section>

<p class="counts" id="counts" aria-live="polite"></p>

<table class="review${hasSentence ? '' : ' no-sentence'}" id="table">
  <caption class="sr-only">Tipps der Rechtschreibbank mit Status und Notiz</caption>
  <thead>
    <tr>
      <th scope="col">Wort</th>
      <th scope="col">Tipp</th>
      <th scope="col">Klasse</th>
      <th scope="col" class="col-sentence">Satz</th>
      <th scope="col">Status</th>
      <th scope="col">Notiz</th>
    </tr>
  </thead>
  <tbody id="rows"></tbody>
</table>

<nav class="pager" aria-label="Seiten">
  <button type="button" id="prev">Zurück</button>
  <span id="page"></span>
  <button type="button" id="next">Weiter</button>
</nav>
</main>

<footer class="help">
  <h2>Bedienung</h2>
  <ul>
    <li><kbd>j</kbd>/<kbd>k</kbd> oder <kbd>↓</kbd>/<kbd>↑</kbd> bewegen den Fokus zwischen den Zeilen, <kbd>n</kbd>
      springt zur nächsten offenen Zeile.</li>
    <li><kbd>1</kbd> offen, <kbd>2</kbd> freigegeben, <kbd>3</kbd> überarbeiten für die fokussierte Zeile.</li>
    <li><kbd>/</kbd> springt in die Suche, <kbd>Esc</kbd> leert sie. In einem Eingabefeld gelten die normalen Tasten.</li>
    <li>Jede Zeile wird einzeln entschieden; die Notiz fasst 300 Zeichen. Nur 50 Zeilen stehen gleichzeitig im DOM,
      Suche und Filter laufen im Speicher.</li>
    <li>„Stand exportieren“ lädt <code>clue-review-&lt;digest&gt;.json</code> mit allen bisherigen Entscheidungen,
      auch als Zwischenstand. „Stand laden“ nimmt denselben Digest wieder auf, „Vorigen Stand übernehmen“ einen
      früheren Entwurf: in beiden Fällen zählt nur ein identischer Zeilen-Hash, neue oder geänderte Zeilen bleiben offen.</li>
    <li>Die Seite lädt nichts nach: kein Netzwerk, keine Audios, kein Upload. Der Zwischenstand liegt nur lokal im
      Browser; die exportierte Datei ist der eigentliche Stand.</li>
  </ul>
  <noscript><p>Ohne JavaScript lässt sich diese Seite nicht bedienen; der eingebettete Snapshot bleibt lesbar.</p></noscript>
</footer>
</div>

<script type="application/json" id="snapshot">${embedded}</script>
<script>${script}</script>
</body>
</html>
`;
}
