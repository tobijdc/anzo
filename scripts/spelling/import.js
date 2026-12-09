#!/usr/bin/env node
// npm run spelling:import -- <bank.csv> [--dry-run]
// Make a CSV spelling word bank live: validate it (anything wrong prints line-numbered errors and changes nothing),
// give every word its stable card id, render its clips into an immutable per-revision store, then publish the cards,
// archives and the revision pointer in one transaction. Words the file no longer names are archived, never deleted, so a
// child's progress is kept, and an older store stays for rounds pinned to it.
// --dry-run reports added / updated / archived / unchanged and the clips that would be rendered, without writing or
// rendering anything. The live database and audio directory come from .env / the environment (ANZO_DATA_DIR,
// ANZO_AUDIO_DIR, ANZO_CONTENT_DIR), like the other operator scripts.
//
// On an installation (/opt/anzo) data/ and audio/ belong to the service user and the developer account cannot open them:
// the command validates the CSV and hands its text on stdin to the same file, run as `anzo` through one exact sudoers rule
// (`--stdin`). That worker never migrates: it refuses unless the live schema is already what the code expects (the
// service installs migrations at startup). In a scratch checkout both are one process, as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../server/src/config.js';
import { openDb, openDbReadOnly, runMigrations } from '../../server/src/db/index.js';
import { readVoices, SPELLING_LOCALES } from '../render-audio/collect.js';
import { lameEncode, modelPath, piperSynthesizer } from '../render-audio/tools.js';
import { formatBankError, formatUnresolved, isNamingKey, publishSpellingBank, SpellingBankError, SpellingCoverageError, SpellingRenderError, validateBank } from './publish.js';

// The installation whose data/ and audio/ the service user owns; the import worker there runs as `anzo`.
export const INSTALLED_ROOT = '/opt/anzo';

const USAGE = `Usage: npm run spelling:import -- <bank.csv> [--dry-run]

  <bank.csv>  header language,word,example_sentence,category; only example_sentence may be empty
  --dry-run   report what would change and which clips would be rendered, without writing anything

The database and audio directory are read from ANZO_DATA_DIR / ANZO_AUDIO_DIR / ANZO_CONTENT_DIR (or .env).`;

/** The first line the installed worker writes, before it touches the database or the audio: the launcher requires it. */
export const WORKER_STARTED = 'anzo-spelling-worker-started\n';

const NOT_READY = 'The live spelling database is not ready; nothing was changed. Restart anzo and wait for /api/live before retrying.';
const NOT_STARTED = 'Spelling import could not start as anzo; nothing was changed. Run ./scripts/install-ops.sh and retry as the developer account.';
const INTERRUPTED = 'Spelling import was interrupted. Check the live bank revision before retrying.';

/** The one thing an import cannot do without: the secret that names a bank's clips (never generated, never defaulted). */
export const NAMING_KEY_REQUIRED = 'Spelling import needs ANZO_SPELLING_AUDIO_SECRET in .env: a 64-character lowercase hex secret '
  + '(node -p "require(\'node:crypto\').randomBytes(32).toString(\'hex\')"). Nothing was changed.';

/** The command's arguments; unknown flags and extra files are errors. */
export function parseArgs(argv) {
  const args = { files: [], dryRun: false, help: false, errors: [] };
  for (const arg of argv) {
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg.startsWith('-')) args.errors.push(`unknown option ${arg}`);
    else args.files.push(arg);
  }
  if (!args.help && args.files.length === 0) args.errors.push('no bank CSV given');
  if (args.files.length > 1) args.errors.push(`expected one bank CSV, got ${args.files.length}`);
  return args;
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
  if (result.dryRun) {
    log(`  clips to render: ${result.clipsToRender.length}${result.clipsToRender.length ? ` (${list(result.clipsToRender.map((c) => c.text))})` : ''}`);
  } else {
    log(`  clips: ${result.clips} in the bank's audio store, ${result.rendered} rendered`);
  }
  log(`bank revision: ${result.revision}`);
}

/** Print a failed import: line-numbered validation errors, failed clips, or the failure itself. */
export function reportImportError(err, { error = console.error } = {}) {
  if (err instanceof SpellingBankError) {
    error('The spelling bank is invalid; nothing was changed.');
    for (const e of err.errors) error(`  ${formatBankError(e)}`);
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
 * success, { code: 1, error } on a validation, rendering or database failure.
 */
export async function runImport({
  file, csvText, db, audioDir, namingKey, contentDir = null, supportedLocales = SPELLING_LOCALES,
  voices, dryRun = false, synthesizer, encode, modelPath: modelPathFn,
  render, planClips, now, hooks, log = console.log, error = console.error,
}) {
  try {
    const text = csvText ?? fs.readFileSync(file, 'utf8');
    const result = await publishSpellingBank({
      db, csvText: text, namingKey, supportedLocales, voices, audioDir, contentDir,
      synthesizer, encode, modelPath: modelPathFn, render, planClips, now, dryRun, hooks, log,
    });
    report(result, { log });
    return { code: 0, result };
  } catch (err) {
    reportImportError(err, { error });
    return { code: 1, error: err };
  }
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
 * Hand the validated CSV to the installed worker, which runs as the service user through one exact sudoers rule: the CSV
 * travels on stdin, so no path and no option of it comes from an argument. The worker writes WORKER_STARTED before it
 * opens anything; without that line nothing ran as `anzo`. Returns { code }.
 */
export function launchInstalledImport(csvText, {
  dryRun = false, spawn = spawnSync, rootDir = INSTALLED_ROOT, namingKey = undefined,
  out = (text) => process.stdout.write(text), error = console.error,
} = {}) {
  // Before dispatching: the worker cannot name a clip without the secret, so nothing is handed to sudo.
  if (!isNamingKey(namingKey)) {
    error(NAMING_KEY_REQUIRED);
    return { code: 1 };
  }
  // Exactly the argument lists deploy/anzo-jobs.sudoers authorises, and the CSV on stdin, never in an argument.
  const child = spawn('sudo', ['-n', '-u', 'anzo', '/usr/bin/node',
    path.join(rootDir, 'scripts/spelling/import.js'), '--stdin', ...(dryRun ? ['--dry-run'] : [])], {
    input: csvText, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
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
    if (child.error) error(`  ${child.error.message}`);
    return { code: 1 };
  }
  out(stdout.slice(WORKER_STARTED.length));
  return { code: 0 };
}

/** The worker: only reachable through the sudoers rule, never from USAGE. Reads the CSV from stdin and never migrates. */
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
  let csvText;
  try {
    csvText = fs.readFileSync(0, 'utf8');
    validateBank(csvText, SPELLING_LOCALES);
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
        csvText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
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
      csvText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
      dryRun: false, synthesizer: piperSynthesizer, encode: lameEncode, modelPath,
    });
    return outcome.code;
  } finally {
    db.close();
  }
}

/** The operator command: validate the file, then import it here (a checkout) or through the installed worker. */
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
  let csvText;
  try {
    csvText = fs.readFileSync(file, 'utf8');
    validateBank(csvText, SPELLING_LOCALES);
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
    return launchInstalledImport(csvText, { dryRun: args.dryRun, spawn, namingKey }).code;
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
      const voices = readVoices(config.contentDir);
      const outcome = await runImport({
        csvText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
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
      csvText, db, audioDir: config.audioDir, namingKey, contentDir: config.contentDir, voices,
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
