#!/usr/bin/env node
// node scripts/spelling/review-clues.js <bank.csv> <draft.jsonl> --out <new-dir>
// node scripts/spelling/review-clues.js <bank.csv> <draft.jsonl> --verify <export.json>
//
// The local review of a clue sidecar and its release check, with no database, no config, no audio and no network.
// Both files are read as strict UTF-8 (a broken byte is an error, never U+FFFD). `--out` validates and writes only
// `snapshot.json` and a self-contained `review.html` into a new or empty directory; `--verify` compares one exported
// review state against the freshly built snapshot and releases nothing unless every row is approved for this digest.
//
// Exit 0 on a written review or a complete export, 1 on invalid data, a wrong export or an I/O error, 2 on a usage error.
// The bank parse runs first: an invalid CSV is reported with its unchanged `line N: field: reason` lines and the sidecar
// is not looked at. Nothing is ever written outside the `--out` directory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSpellingBank } from '../../server/src/spelling/bank.js';
import { CLUE_LOCALE, decodeUtf8Strict, formatClueDiagnostic, parseSpellingClues } from '../../server/src/spelling/clues.js';
import { buildReviewHtml, buildSnapshot, verifyReviewExport } from './clue-review.js';
import { formatBankError } from './publish.js';

const SNAPSHOT_FILE = 'snapshot.json';
const REVIEW_FILE = 'review.html';

const USAGE = `Usage: node scripts/spelling/review-clues.js <bank.csv> <draft.jsonl> --out <new-dir>
       node scripts/spelling/review-clues.js <bank.csv> <draft.jsonl> --verify <export.json>

  <bank.csv>        header language,word,example_sentence,category; only example_sentence may be empty
  <draft.jsonl>     one {"word": ..., "clue": ...} per line, every card exactly once

  --out <new-dir>   validate both files and write only ${SNAPSHOT_FILE} and ${REVIEW_FILE} there;
                    the directory must not exist yet or must be empty
  --verify <file>   release check: exact schema version 1, this digest, every row hash exactly once in
                    "approved", no unknown or duplicate hash, and an empty "flagged" list

Both files are read as strict UTF-8 and nothing is written outside --out. Exit 0 when the review is written or the
export releases this bank, 1 on invalid data, a wrong export or an I/O error, 2 on a usage error.`;

/** The command's arguments: two paths and exactly one of --out/--verify; unknown flags are errors. */
export function parseArgs(argv) {
  const args = { files: [], out: null, verify: null, help: false, errors: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (arg === '--out' || arg === '--verify') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        args.errors.push(`option ${arg} expects a path`);
        continue;
      }
      i += 1;
      const key = arg === '--out' ? 'out' : 'verify';
      if (args[key] !== null) args.errors.push(`option ${arg} given more than once`);
      else args[key] = value;
      continue;
    }
    if (arg.startsWith('-')) {
      args.errors.push(`unknown option ${arg}`);
      continue;
    }
    args.files.push(arg);
  }
  if (!args.help) {
    if (args.files.length < 2) args.errors.push('expected two files: <bank.csv> <draft.jsonl>');
    else if (args.files.length > 2) args.errors.push(`expected two files, got ${args.files.length}`);
    if ((args.out === null) === (args.verify === null)) {
      args.errors.push('give exactly one of --out <new-dir> and --verify <export.json>');
    }
  }
  return args;
}

/** Read one file as strict UTF-8 → { ok, text } or { ok: false, code, reason }. */
function readUtf8(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    return { ok: false, code: 'unreadable', reason: `cannot be read: ${err.message}` };
  }
  const decoded = decodeUtf8Strict(bytes);
  return { ...decoded, code: decoded.ok ? null : 'invalid_utf8' };
}

/** Whether a directory is a safe target: it must not exist yet, or exist and be empty. Null when it is safe. */
export function outDirectoryProblem(dir) {
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch (err) {
    return err.code === 'ENOENT' ? null : `cannot be inspected: ${err.message}`;
  }
  if (!stat.isDirectory()) return 'exists and is not a directory';
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    return `cannot be read: ${err.message}`;
  }
  if (entries.length === 0) return null;
  const shown = entries.slice(0, 3).join(', ');
  return `already exists and is not empty (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}: `
    + `${shown}${entries.length > 3 ? ', …' : ''})`;
}

/**
 * The whole command; returns the exit code and prints to the given sinks (both injectable for a test). `read` returns
 * { ok, text } or { ok: false, code, reason }.
 */
export function main(argv, { read = readUtf8, log = console.log, error = console.error } = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    log(USAGE);
    return 0;
  }
  if (args.errors.length > 0) {
    for (const problem of args.errors) error(problem);
    error(USAGE);
    return 2;
  }
  const [bankFile, clueFile] = args.files;

  const bankText = read(bankFile);
  if (!bankText.ok) {
    error(`${bankFile}: ${bankText.code}: ${bankText.reason}`);
    return 1;
  }
  const bank = parseSpellingBank(bankText.text, [CLUE_LOCALE]);
  if (!bank.ok) {
    error(`The spelling bank ${bankFile} is invalid:`);
    for (const problem of bank.errors) error(`  ${formatBankError(problem)}`);
    error('The clue file was not read.');
    return 1;
  }

  const clueText = read(clueFile);
  if (!clueText.ok) {
    error(`${clueFile}: ${clueText.code}: ${clueText.reason}`);
    return 1;
  }
  const clues = parseSpellingClues(clueText.text, bank.rows);
  if (!clues.ok) {
    error(`The clue file ${clueFile} is not valid: ${clues.errors.length} error(s).`);
    for (const problem of clues.errors) error(`  ${formatClueDiagnostic(problem)}`);
    error('Nothing was written and nothing was released.');
    return 1;
  }

  const snapshot = buildSnapshot(bank.rows, clues.cluesByWord, clues.warningsByWord);
  log(`${bankFile}: ${bank.rows.length} card(s)`);
  log(`${clueFile}: ${clues.cluesByWord.size} clue(s), ${clues.warnings.length} warning(s)`);
  log(`review digest ${snapshot.digest}`);

  if (args.verify !== null) {
    const exportText = read(args.verify);
    if (!exportText.ok) {
      error(`${args.verify}: ${exportText.code}: ${exportText.reason}`);
      return 1;
    }
    const result = verifyReviewExport(snapshot, exportText.text);
    const value = result.value ?? {};
    const approved = Array.isArray(value.approved) ? value.approved.length : 0;
    const flagged = Array.isArray(value.flagged) ? value.flagged.length : 0;
    log(`${args.verify}: ${approved} approved, ${flagged} flagged`);
    if (!result.ok) {
      for (const problem of result.violations) error(formatClueDiagnostic(problem));
      error(`The review export does not release this bank: ${result.violations.length} violation(s).`);
      return 1;
    }
    log(`The review export is complete: every one of the ${snapshot.rows.length} row(s) is approved for this digest.`);
    return 0;
  }

  const dir = args.out;
  const problem = outDirectoryProblem(dir);
  if (problem !== null) {
    error(`The output directory ${dir} ${problem}; nothing was written.`);
    return 1;
  }
  const snapshotText = `${JSON.stringify(snapshot)}\n`;
  const html = buildReviewHtml(snapshot);
  const snapshotPath = path.join(dir, SNAPSHOT_FILE);
  const reviewPath = path.join(dir, REVIEW_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(snapshotPath, snapshotText);
    fs.writeFileSync(reviewPath, html);
  } catch (err) {
    error(`Cannot write the review to ${dir}: ${err.message}`);
    return 1;
  }
  log(`wrote ${snapshotPath} (${Buffer.byteLength(snapshotText)} bytes)`);
  log(`wrote ${reviewPath} (${Buffer.byteLength(html)} bytes)`);
  log(`${snapshot.rows.length} row(s), ${snapshot.warnings.length} warning(s) in the snapshot.`);
  if (clues.warnings.length > 0) {
    log('Warnings are embedded in the snapshot for the review filters; they never block.');
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
