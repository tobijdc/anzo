#!/usr/bin/env node
// npm run spelling:clues:check -- <bank.csv> <draft.jsonl>
// Offline check of an explanation sidecar against a spelling bank CSV: the same core the later import, review and publish
// steps use, with no database, no config, no audio and no network. Both files are read as strict UTF-8 (a broken byte is
// an error, never U+FFFD) and nothing is ever written.
//
// Exit 0 when the sidecar is valid (warnings are allowed and printed), 1 when the data or a file is wrong, 2 on a usage
// error. The bank parse runs first: an invalid CSV is reported with its unchanged `line N: field: reason` lines and the
// sidecar is not looked at.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLUE_LOCALE, decodeUtf8Strict, formatClueDiagnostic, parseSpellingClues } from '../../server/src/spelling/clues.js';
import { formatBankError } from './publish.js';
import { parseSpellingBank } from '../../server/src/spelling/bank.js';

const USAGE = `Usage: npm run spelling:clues:check -- <bank.csv> <draft.jsonl>

  <bank.csv>       header language,word,example_sentence,category; only example_sentence may be empty
  <draft.jsonl>    one {"word": ..., "clue": ...} per line, every card exactly once

Reads both files as strict UTF-8 and writes nothing. Exit 0 when the sidecar is valid, 1 on a wrong data or file,
2 on a usage error. Warnings are printed and never change the exit code.`;

/** The command's arguments; two paths, nothing guessed, unknown flags are errors. */
export function parseArgs(argv) {
  const args = { files: [], help: false, errors: [] };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg.startsWith('-')) args.errors.push(`unknown option ${arg}`);
    else args.files.push(arg);
  }
  if (!args.help) {
    if (args.files.length < 2) args.errors.push('expected two files: <bank.csv> <draft.jsonl>');
    else if (args.files.length > 2) args.errors.push(`expected two files, got ${args.files.length}`);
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

/** The whole command; returns the exit code and prints to the given sinks (both injectable for a test). */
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
    error('The clue file was not checked.');
    return 1;
  }

  const clueText = read(clueFile);
  if (!clueText.ok) {
    error(`${clueFile}: ${clueText.code}: ${clueText.reason}`);
    return 1;
  }
  const clues = parseSpellingClues(clueText.text, bank.rows);

  log(`${bankFile}: ${bank.rows.length} card(s)`);
  log(`${clueFile}: ${clues.cluesByWord.size} usable clue(s)`);
  log(`${clues.errors.length} error(s), ${clues.warnings.length} warning(s)`);
  if (clues.errors.length > 0) {
    log('');
    for (const problem of clues.errors) log(formatClueDiagnostic(problem));
  }
  if (clues.warnings.length > 0) {
    log('');
    log('warnings:');
    for (const problem of clues.warnings) log(`  ${formatClueDiagnostic(problem)}`);
  }
  if (clues.errors.length > 0) {
    log('');
    log('The clue file is not ready: fix the errors above. Warnings do not block.');
  }
  return clues.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
