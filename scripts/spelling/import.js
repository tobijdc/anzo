#!/usr/bin/env node
// npm run spelling:import -- <bank.csv> [--clues <clue.jsonl> --review <release.json>] [--dry-run]
// Make a CSV spelling word bank live: validate it (anything wrong prints line-numbered errors and changes nothing),
// give every word its stable card id, render its clips into an immutable per-revision store, then publish the cards,
// archives and the revision pointer in one transaction. Words the file no longer names are archived, never deleted, so a
// child's progress is kept, and an older store stays for rounds pinned to it.
//
// The CSV alone is the card source. A card's explanation (the "clue" a round may show) comes from a separate JSONL
// sidecar and is only accepted together with the review export that released it: `--clues <file> --review <file>`, both
// or neither. Both files are validated here, against the CSV text this command actually reads, before config, database,
// sudo or audio: every card exactly once, a displayable text, no leak of the word, and an export whose digest matches
// this very bank and whose `approved` list covers every row with nothing flagged. Once a live card carries a clue, a
// CSV-only run is refused (`clues_required`) instead of guessing what should happen to the live texts.
// The clue is text, never audio: it is not part of the bank revision, so a clue-only change keeps the store, the MP3s
// and the URLs and renders nothing.
// --dry-run reports added / updated / archived / unchanged, the clues new or changed, whether a new audio revision would
// be needed and the clips that would be rendered, without writing or rendering anything. The live database and audio
// directory come from .env / the environment (ANZO_DATA_DIR, ANZO_AUDIO_DIR, ANZO_CONTENT_DIR), like the other operator
// scripts.
//
// On an installation (/opt/anzo) data/ and audio/ belong to the service user and the developer account cannot open them:
// the command validates everything and hands the texts on stdin to the same file, run as `anzo` through one exact
// sudoers rule (`--stdin`). Without clues that stdin is the raw CSV; with clues it is the envelope
// `ANZO-SPELLING-IMPORT/1\n` followed by JSON.stringify({csvText, cluesText, reviewText}) — no path and no option of the
// import travels in an argument, and deploy/anzo-jobs.sudoers keeps its two authorised argument lists. That worker never
// migrates: it refuses unless the live schema is already what the code expects (the service installs migrations at
// startup). In a scratch checkout both are one process, as before; its dry run never migrates either.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../server/src/config.js';
import { openDb, openDbReadOnly, runMigrations } from '../../server/src/db/index.js';
import { readVoices, SPELLING_LOCALES } from '../render-audio/collect.js';
import { lameEncode, modelPath, piperSynthesizer } from '../render-audio/tools.js';
import { decodeUtf8Strict, formatClueDiagnostic, parseSpellingClues } from '../../server/src/spelling/clues.js';
import { buildSnapshot, verifyReviewExport } from './clue-review.js';
import {
  formatBankError, formatUnresolved, isNamingKey, publishSpellingBank, SpellingBankError, SpellingClueError,
  SpellingCluesRequiredError, SpellingCoverageError, SpellingRenderError, SpellingReviewError, validateBank,
} from './publish.js';

// The installation whose data/ and audio/ the service user owns; the import worker there runs as `anzo`.
export const INSTALLED_ROOT = '/opt/anzo';

const USAGE = `Usage: npm run spelling:import -- <bank.csv> [--clues <clue.jsonl> --review <release.json>] [--dry-run]

  <bank.csv>           header language,word,example_sentence,category; only example_sentence may be empty
  --clues <file>       the explanation sidecar: one {"word": ..., "clue": ...} per line, every card exactly once
  --review <file>      the review export that released exactly these texts (version 1, current digest, every row
                       approved, nothing flagged); --clues and --review are given together or not at all
  --dry-run            report what would change, whether a new audio revision is needed, and which clips would be
                       rendered, without writing anything

Once a live card carries a clue, an import without --clues and --review is refused (clues_required): a CSV-only run never
drops, keeps or mixes the live texts. The database and audio directory are read from ANZO_DATA_DIR / ANZO_AUDIO_DIR /
ANZO_CONTENT_DIR (or .env). Exit 0 on success, 1 on a data, review or I/O error, 2 on a usage error.`;

/** The first line the installed worker writes, before it touches the database or the audio: the launcher requires it. */
export const WORKER_STARTED = 'anzo-spelling-worker-started\n';

/** The reserved first line of the stdin envelope that carries the CSV together with its clue sidecar and review export. */
export const IMPORT_ENVELOPE = 'ANZO-SPELLING-IMPORT/';
export const IMPORT_ENVELOPE_VERSION = 1;
const ENVELOPE_MARK = `${IMPORT_ENVELOPE}${IMPORT_ENVELOPE_VERSION}`;
const ENVELOPE_KEYS = ['csvText', 'cluesText', 'reviewText'];

const NOT_READY = 'The live spelling database is not ready; nothing was changed. Restart anzo and wait for /api/live before retrying.';
const NOT_STARTED = 'Spelling import could not start as anzo; nothing was changed. Run ./scripts/install-ops.sh and retry as the developer account.';
const INTERRUPTED = 'Spelling import was interrupted. Check the live bank revision before retrying.';
const CLUE_COLUMN_MISSING = 'This spelling database predates the clue column; nothing was changed. A dry run never migrates: '
  + 'let the service apply the upgrade (or run the import once without --dry-run in a scratch checkout) and retry.';

/** The one thing an import cannot do without: the secret that names a bank's clips (never generated, never defaulted). */
export const NAMING_KEY_REQUIRED = 'Spelling import needs ANZO_SPELLING_AUDIO_SECRET in .env: a 64-character lowercase hex secret '
  + '(node -p "require(\'node:crypto\').randomBytes(32).toString(\'hex\')"). Nothing was changed.';

/**
 * The command's arguments; unknown flags, a flag where a path belongs, a repeated path option, extra files and a
 * half-given --clues/--review pair are all usage errors.
 */
export function parseArgs(argv) {
  const args = { files: [], dryRun: false, help: false, clues: null, review: null, errors: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (arg === '--clues' || arg === '--review') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        args.errors.push(`option ${arg} expects a file path`);
        continue;
      }
      i += 1;
      const key = arg === '--clues' ? 'clues' : 'review';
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
    if (args.files.length === 0) args.errors.push('no bank CSV given');
    else if (args.files.length > 1) args.errors.push(`expected one bank CSV, got ${args.files.length}`);
    if ((args.clues === null) !== (args.review === null)) args.errors.push('--clues and --review are given together or not at all');
  }
  return args;
}

/** Read one file as strict UTF-8 → { ok, text } or { ok: false, code, reason }; a broken byte is never U+FFFD. */
export function readUtf8(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    return { ok: false, code: 'unreadable', reason: `cannot be read: ${err.message}`, text: null };
  }
  const decoded = decodeUtf8Strict(bytes);
  return { ...decoded, code: decoded.ok ? null : 'invalid_utf8' };
}

/**
 * Validate a CSV together with its clue sidecar and review export, on exactly the strings the caller read. Returns
 * { cluesByWord, reviewDigest }; throws SpellingBankError, SpellingClueError or SpellingReviewError. The CSV parse runs
 * first, so an invalid bank is reported with its unchanged line-numbered lines and the sidecar is not looked at.
 */
export function checkClueInputs(csvText, cluesText, reviewText, supportedLocales = SPELLING_LOCALES) {
  if (typeof cluesText !== 'string' || typeof reviewText !== 'string') {
    throw new TypeError('checkClueInputs: cluesText and reviewText must be strings');
  }
  const rows = validateBank(csvText, supportedLocales);
  const clues = parseSpellingClues(cluesText, rows);
  if (!clues.ok) throw new SpellingClueError(clues.errors);
  const snapshot = buildSnapshot(rows, clues.cluesByWord, clues.warningsByWord);
  const review = verifyReviewExport(snapshot, reviewText);
  if (!review.ok) throw new SpellingReviewError(review.violations);
  return { cluesByWord: clues.cluesByWord, reviewDigest: snapshot.digest, warnings: clues.warnings };
}

const list = (words, max = 8) => (words.length <= max ? words.join(', ') : `${words.slice(0, max).join(', ')} … and ${words.length - max} more`);

/** Print what the import did (or would do). */
export function report(result, { log = console.log } = {}) {
  const s = result.summary;
  const prefix = result.dryRun ? 'dry run — ' : '';
  log(`${prefix}${s.total} card(s): ${s.added} added, ${s.updated} updated, ${s.archived} archived, ${s.unchanged} unchanged`);
  if (s.addedWords.length) log(`  added: ${list(s.addedWords)}`);
  if (s.updatedWords.length) log(`  updated: ${list(s.updatedWords)}`);
  if (s.archivedWords.length) log(`  archived: ${list(s.archivedWords)}`);
  if (result.clues) {
    log(`  clues: ${result.clues.total}/${s.total} card(s), ${result.clues.changed} new or changed, ${result.clues.unchanged} unchanged`);
  } else {
    log('  clues: none (no --clues/--review given; every card stays without a clue)');
  }
  log(`  review digest: ${result.reviewDigest ?? 'none'}`);
  const sameRevision = result.currentRevision === result.revision;
  if (result.dryRun) {
    log(`  clips to render: ${result.clipsToRender.length}${result.clipsToRender.length ? ` (${list(result.clipsToRender.map((c) => c.text))})` : ''}`);
    const clipsToRender = result.clipsToRender.length;
    const clueChangeNote = (result.clues?.changed ?? 0) > 0 ? ' — a clue is not audio' : '';
    log(sameRevision
      ? (clipsToRender === 0
        ? `  audio revision: unchanged (${result.revision}); no new store and no synthesis is needed${clueChangeNote}`
        : `  audio revision: unchanged (${result.revision}); but ${clipsToRender} clip(s) are missing/defective and would be rendered/repaired`)
      : `  audio revision: new (${result.currentRevision ?? 'none'} → ${result.revision}); the bank needs a new store`);
  } else {
    log(`  clips: ${result.clips} in the bank's audio store, ${result.rendered} rendered`);
  }
  log(`bank revision: ${result.revision}${sameRevision ? ' (unchanged)' : ''}`);
}

/** Print a failed import: line-numbered validation errors, failed clips, or the failure itself. */
export function reportImportError(err, { error = console.error } = {}) {
  if (err instanceof SpellingBankError) {
    error('The spelling bank is invalid; nothing was changed.');
    for (const e of err.errors) error(`  ${formatBankError(e)}`);
  } else if (err instanceof SpellingClueError) {
    error('The clue file is invalid; nothing was changed.');
    for (const e of err.errors) error(`  ${formatClueDiagnostic(e)}`);
  } else if (err instanceof SpellingReviewError) {
    error('The review export does not release this bank; nothing was changed.');
    for (const e of err.violations) error(`  ${formatClueDiagnostic(e)}`);
  } else if (err instanceof SpellingCluesRequiredError) {
    error(`${err.code}: ${err.reason}`);
    error('Nothing was changed: a CSV-only import never drops, keeps or mixes the live bank\'s clues.');
  } else if (err instanceof SpellingRenderError) {
    error('Audio could not be rendered; nothing was changed.');
    for (const f of err.failures) error(`  ${f.file} "${f.text}": ${f.error}`);
  } else if (err instanceof SpellingCoverageError) {
    error('The bank\'s audio is incomplete; nothing was changed.');
    for (const lookup of err.unresolved) error(`  ${formatUnresolved(lookup)}: no playable clip in the bank's audio store`);
  } else {
    error(`Spelling import failed; nothing was changed: ${err.message}`);
  }
}

/**
 * Run an import with explicit dependencies (the command and its tests both use this). Returns { code, result } on
 * success, { code: 1, error } on a validation, rendering or database failure. `cluesText`/`reviewText` travel together:
 * the same checks the launcher makes run here too, so a direct caller has no way around them.
 */
export async function runImport({
  file, csvText, cluesText = null, reviewText = null, db, audioDir, namingKey, contentDir = null,
  supportedLocales = SPELLING_LOCALES, voices, dryRun = false, synthesizer, encode, modelPath: modelPathFn,
  render, planClips, now, hooks, log = console.log, error = console.error,
}) {
  try {
    const text = csvText ?? readUtf8Text(file);
    if ((cluesText === null) !== (reviewText === null)) {
      throw new Error('--clues and --review are given together or not at all');
    }
    const checked = cluesText === null
      ? { cluesByWord: null, reviewDigest: null }
      : checkClueInputs(text, cluesText, reviewText, supportedLocales);
    const result = await publishSpellingBank({
      db, csvText: text, namingKey, supportedLocales, voices, audioDir, contentDir,
      cluesByWord: checked.cluesByWord, reviewDigest: checked.reviewDigest,
      synthesizer, encode, modelPath: modelPathFn, render, planClips, now, dryRun, hooks, log,
    });
    report(result, { log });
    return { code: 0, result };
  } catch (err) {
    reportImportError(err, { error });
    return { code: 1, error: err };
  }
}

/** The fallback read of runImport when a caller passes `file` instead of `csvText`: strict UTF-8, never U+FFFD. */
function readUtf8Text(file) {
  const read = readUtf8(file);
  if (!read.ok) throw new Error(`${file}: ${read.code}: ${read.reason}`);
  return read.text;
}

/** The highest migration number the code ships: the schema the live database must already have. */
export function latestMigration(rootDir) {
  const dir = path.join(rootDir, 'server', 'src', 'db', 'migrations');
  const versions = fs.readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).map((f) => parseInt(f, 10));
  return versions.length ? Math.max(...versions) : 0;
}

/** The version recorded in the live database, or a thrown error naming what could not be read. */
function liveSchemaVersion(dataDir) {
  const db = openDbReadOnly(dataDir);
  try {
    return db.prepare('SELECT MAX(version) FROM schema_migrations').pluck().get();
  } finally {
    db.close();
  }
}

/**
 * The stdin envelope of a clue import: the reserved first line, then the three texts as one JSON object. The writer and
 * the reader share it, so the worker can compare the payload with its own canonical serialisation.
 */
export function encodeImportEnvelope({ csvText, cluesText, reviewText }) {
  return `${ENVELOPE_MARK}\n${JSON.stringify({ csvText, cluesText, reviewText })}`;
}

/**
 * Read the stdin envelope. Returns { ok: true, csvText, cluesText, reviewText } or { ok: false, reason }. A wrong
 * version, a broken body, a missing/unknown member, a non-string member, a duplicate member or any whitespace that is
 * not the canonical form is refused: there is never a fallback to reading the envelope as CSV.
 */
export function decodeImportEnvelope(text) {
  const newline = text.indexOf('\n');
  if (newline === -1) return { ok: false, reason: `expected ${JSON.stringify(ENVELOPE_MARK)} on the first line` };
  const header = text.slice(0, newline);
  if (header !== ENVELOPE_MARK) {
    return {
      ok: false,
      reason: header.startsWith(IMPORT_ENVELOPE)
        ? `unsupported envelope version ${JSON.stringify(header.slice(IMPORT_ENVELOPE.length))}; the only accepted version is ${IMPORT_ENVELOPE_VERSION}`
        : `expected the first line to be ${JSON.stringify(ENVELOPE_MARK)}`,
    };
  }
  const body = text.slice(newline + 1);
  let value;
  try {
    value = JSON.parse(body);
  } catch (err) {
    return { ok: false, reason: `not valid JSON: ${err.message}` };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: `the payload must be one JSON object with ${ENVELOPE_KEYS.join(', ')}` };
  }
  const keys = Object.keys(value);
  const missing = ENVELOPE_KEYS.filter((key) => !keys.includes(key));
  const extra = keys.filter((key) => !ENVELOPE_KEYS.includes(key));
  if (missing.length > 0) return { ok: false, reason: `the payload misses ${missing.map((k) => JSON.stringify(k)).join(', ')}` };
  if (extra.length > 0) return { ok: false, reason: `the payload has unknown member(s) ${extra.map((k) => JSON.stringify(k)).join(', ')}` };
  for (const key of ENVELOPE_KEYS) {
    if (typeof value[key] !== 'string') return { ok: false, reason: `the member ${JSON.stringify(key)} must be a string` };
  }
  const canonical = { csvText: value.csvText, cluesText: value.cluesText, reviewText: value.reviewText };
  if (JSON.stringify(canonical) !== body) {
    return {
      ok: false,
      reason: 'the payload is not the canonical form the importer writes (duplicate member, other member order or extra '
        + `whitespace); write ${JSON.stringify(ENVELOPE_MARK)} and then JSON.stringify({csvText, cluesText, reviewText})`,
    };
  }
  return { ok: true, ...canonical };
}

/**
 * Hand the validated texts to the installed worker, which runs as the service user through one exact sudoers rule: the
 * CSV travels on stdin (alone, or inside the envelope together with its clues and release), so no path and no option of
 * it comes from an argument. The worker writes WORKER_STARTED before it opens anything; without that line nothing ran as
 * `anzo`. Returns { code }.
 */
export function launchInstalledImport(csvText, {
  dryRun = false, cluesText = null, reviewText = null, spawn = spawnSync, rootDir = INSTALLED_ROOT, namingKey = undefined,
  out = (text) => process.stdout.write(text), error = console.error,
} = {}) {
  // Before dispatching: the worker cannot name a clip without the secret, so nothing is handed to sudo.
  if (!isNamingKey(namingKey)) {
    error(NAMING_KEY_REQUIRED);
    return { code: 1 };
  }
  if ((cluesText === null) !== (reviewText === null)) {
    error('--clues and --review are given together or not at all; nothing was changed.');
    return { code: 1 };
  }
  const input = cluesText === null ? csvText : encodeImportEnvelope({ csvText, cluesText, reviewText });
  // Exactly the argument lists deploy/anzo-jobs.sudoers authorises, and the texts on stdin, never in an argument.
  const child = spawn('sudo', ['-n', '-u', 'anzo', '/usr/bin/node',
    path.join(rootDir, 'scripts/spelling/import.js'), '--stdin', ...(dryRun ? ['--dry-run'] : [])], {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
    maxBuffer: 16 * 1024 * 1024, timeout: 30 * 60 * 1000,
  });
  const stdout = typeof child.stdout === 'string' ? child.stdout : '';
  if (!stdout.startsWith(WORKER_STARTED)) {
    error(NOT_STARTED);
    if (child.error) error(`  ${child.error.message}`);
    return { code: 1 };
  }
  if (child.error || child.signal || child.status !== 0) {
    // The worker had started: it may have rendered or committed. Never claim that nothing changed.
    error(INTERRUPTED);
    error('  A clue import can commit its texts without touching the audio revision: rerun the same --dry-run and compare '
      + 'the clue counts (new or changed) and the bank revision.');
    if (child.error) error(`  ${child.error.message}`);
    return { code: 1 };
  }
  out(stdout.slice(WORKER_STARTED.length));
  return { code: 0 };
}

/** The worker: only reachable through the sudoers rule, never from USAGE. Reads stdin and never migrates. */
async function workerMain(argv) {
  const dryRun = argv.length === 2 && argv[0] === '--stdin' && argv[1] === '--dry-run';
  const plain = argv.length === 1 && argv[0] === '--stdin';
  if (!dryRun && !plain) {
    console.error(`The installed spelling import accepts only --stdin [--dry-run]; nothing was changed.`);
    return 1;
  }
  const config = loadConfig();
  if (config.rootDir !== INSTALLED_ROOT || os.userInfo().username !== 'anzo') {
    console.error(`The installed spelling import runs only as anzo from ${INSTALLED_ROOT}; nothing was changed.`);
    return 1;
  }
  // Raw CSV, or the envelope carrying the CSV with its clue sidecar and release; a broken envelope never falls back.
  let csvText;
  let cluesText = null;
  let reviewText = null;
  try {
    const stdin = readUtf8(0);
    if (!stdin.ok) {
      console.error(`The spelling import's stdin is not valid UTF-8: ${stdin.reason}; nothing was changed.`);
      return 1;
    }
    if (stdin.text.startsWith(IMPORT_ENVELOPE)) {
      const envelope = decodeImportEnvelope(stdin.text);
      if (!envelope.ok) {
        console.error(`The spelling import envelope is invalid: ${envelope.reason}; nothing was changed.`);
        return 1;
      }
      ({ csvText, cluesText, reviewText } = envelope);
    } else {
      csvText = stdin.text;
    }
    validateBank(csvText, SPELLING_LOCALES);
    if (cluesText !== null) checkClueInputs(csvText, cluesText, reviewText);
  } catch (err) {
    reportImportError(err, { error: console.error });
    return 1;
  }
  // loadConfig() has read .env by now; a missing secret is refused here, before the start marker and any write.
  const namingKey = process.env.ANZO_SPELLING_AUDIO_SECRET;
  if (!isNamingKey(namingKey)) {
    console.error(NAMING_KEY_REQUIRED);
    return 1;
  }
  // Everything after this line may have written audio or committed cards; the launcher reports the difference.
  process.stdout.write(WORKER_STARTED);

  const expected = latestMigration(config.rootDir);
  let version;
  try {
    if (!fs.existsSync(path.join(config.dataDir, 'anzo.sqlite'))) throw new Error(`no database in ${config.dataDir}`);
    version = liveSchemaVersion(config.dataDir);
  } catch (err) {
    console.error(NOT_READY);
    console.error(`  ${err.message}`);
    return 1;
  }
  if (typeof version !== 'number' || version < expected) {
    console.error(NOT_READY);
    console.error(`  the live schema is at ${version ?? 'no version'}, the code expects ${expected}`);
    return 1;
  }

  if (dryRun) {
    const db = openDbReadOnly(config.dataDir);
    try {
      const voices = readVoices(config.contentDir);
      const outcome = await runImport({
        csvText, cluesText, reviewText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
        dryRun: true, synthesizer: piperSynthesizer, encode: lameEncode, modelPath,
      });
      return outcome.code;
    } finally {
      db.close();
    }
  }

  const db = openDb(config.dataDir, { fileMustExist: true });
  try {
    const voices = readVoices(config.contentDir);
    const outcome = await runImport({
      csvText, cluesText, reviewText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
      dryRun: false, synthesizer: piperSynthesizer, encode: lameEncode, modelPath,
    });
    return outcome.code;
  } finally {
    db.close();
  }
}

/** The operator command: validate the files, then import them here (a checkout) or through the installed worker. */
export async function main(argv = process.argv.slice(2), { spawn = spawnSync, rootDir = null } = {}) {
  if (argv.includes('--stdin')) return workerMain(argv);
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.errors.length) {
    for (const e of args.errors) console.error(e);
    console.error(USAGE);
    return 2;
  }
  const file = path.resolve(args.files[0]);
  // Validate before anything else: an invalid file must not even create or migrate a database, and is never dispatched.
  // Every input is read exactly once, as strict UTF-8, and never read again after a path would need service rights.
  const bankText = readUtf8(file);
  if (!bankText.ok) {
    console.error(`${file}: ${bankText.code}: ${bankText.reason}`);
    return 1;
  }
  const csvText = bankText.text;
  let cluesText = null;
  let reviewText = null;
  if (args.clues !== null) {
    const read = [[args.clues, 'clues'], [args.review, 'review']];
    const texts = {};
    for (const [given, key] of read) {
      const target = path.resolve(given);
      const text = readUtf8(target);
      if (!text.ok) {
        console.error(`${given}: ${text.code}: ${text.reason}`);
        return 1;
      }
      texts[key] = text.text;
    }
    cluesText = texts.clues;
    reviewText = texts.review;
  }
  try {
    validateBank(csvText, SPELLING_LOCALES);
    if (cluesText !== null) checkClueInputs(csvText, cluesText, reviewText);
  } catch (err) {
    reportImportError(err, { error: console.error });
    return 1;
  }

  const config = loadConfig();
  // The clip-naming secret comes from .env (loadConfig reads it) or the environment, never from SESSION_SECRET.
  const namingKey = process.env.ANZO_SPELLING_AUDIO_SECRET;
  if (!isNamingKey(namingKey)) {
    console.error(NAMING_KEY_REQUIRED);
    return 1;
  }
  if ((rootDir ?? config.rootDir) === INSTALLED_ROOT) {
    if (process.getuid?.() === 0) {
      console.error('Run spelling:import as the developer account, without sudo; nothing was changed.');
      return 1;
    }
    return launchInstalledImport(csvText, { dryRun: args.dryRun, cluesText, reviewText, spawn, namingKey }).code;
  }

  if (args.dryRun) {
    const dbFile = path.join(config.dataDir, 'anzo.sqlite');
    if (!fs.existsSync(dbFile)) {
      console.log('Nothing has been published yet; the database does not exist.');
      return 0;
    }
    const db = openDbReadOnly(config.dataDir);
    try {
      const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('spelling_cards', 'app_settings')`).all();
      if (tables.length !== 2) {
        console.log('Nothing has been published yet; the spelling-bank schema is not installed.');
        return 0;
      }
      // A dry run never migrates: an older schema is reported, so the live rows (and their clues) are never guessed at.
      const columns = db.prepare("SELECT name FROM pragma_table_info('spelling_cards')").pluck().all();
      if (!columns.includes('clue')) {
        console.error(CLUE_COLUMN_MISSING);
        return 1;
      }
      const voices = readVoices(config.contentDir);
      const outcome = await runImport({
        csvText, cluesText, reviewText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
        dryRun: true, synthesizer: piperSynthesizer, encode: lameEncode, modelPath,
      });
      return outcome.code;
    } finally {
      db.close();
    }
  }

  const db = openDb(config.dataDir);
  try {
    runMigrations(db);
    const voices = readVoices(config.contentDir);
    const outcome = await runImport({
      csvText, cluesText, reviewText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
      dryRun: args.dryRun, synthesizer: piperSynthesizer, encode: lameEncode, modelPath,
    });
    return outcome.code;
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
