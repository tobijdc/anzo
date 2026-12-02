#!/usr/bin/env node
// npm run spelling:import -- <bank.csv> [--dry-run]
// Make a CSV spelling word bank live: validate it (anything wrong prints line-numbered errors and changes nothing),
// give every word its stable card id, render its clips, then publish the cards, archives and bank revision in one
// transaction. Words the file no longer names are archived, never deleted, so a child's progress is kept.
// --dry-run reports added / updated / archived / unchanged and the clips that would be rendered, without writing or
// rendering anything. The live database and audio directory come from .env / the environment (ANZO_DATA_DIR,
// ANZO_AUDIO_DIR, ANZO_CONTENT_DIR), like the other operator scripts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../server/src/config.js';
import { openDb, openDbReadOnly, runMigrations } from '../../server/src/db/index.js';
import { collectClips, readVoices, SPELLING_LOCALES } from '../render-audio/collect.js';
import { lameEncode, modelPath, piperSynthesizer } from '../render-audio/tools.js';
import { formatBankError, publishSpellingBank, SpellingBankError, SpellingRenderError, validateBank } from './publish.js';

const USAGE = `Usage: npm run spelling:import -- <bank.csv> [--dry-run]

  <bank.csv>  header language,word,example_sentence,category; only example_sentence may be empty
  --dry-run   report what would change and which clips would be rendered, without writing anything

The database and audio directory are read from ANZO_DATA_DIR / ANZO_AUDIO_DIR / ANZO_CONTENT_DIR (or .env).`;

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
    if (result.clipsToDelete.length) log(`  clips to delete: ${result.clipsToDelete.length}`);
  } else {
    log(`  clips: ${result.clips} in the manifest, ${result.rendered} rendered${result.trimmed ? ', manifest trimmed' : ''}`);
  }
  log(`bank revision: ${result.revision}`);
}

/** Print a failed import: line-numbered validation errors, failed clips, or the failure itself. */
export function reportImportError(err, { error = console.error } = {}) {
  if (err instanceof SpellingBankError) {
    error('The spelling bank is invalid; nothing was changed.');
    for (const e of err.errors) error(`  ${formatBankError(e)}`);
  } else if (err instanceof SpellingRenderError) {
    error(err.afterCommit
      ? 'The bank was published, but its audio could not be trimmed to the new bank.'
      : 'Audio could not be rendered; nothing was changed.');
    for (const f of err.failures) error(`  ${f.file} "${f.text}": ${f.error}`);
  } else if (err.published) {
    error(`The bank is published and its audio is in place; no rollback is needed: ${err.message}`);
  } else {
    error(`Spelling import failed; nothing was changed: ${err.message}`);
  }
}

/**
 * Run an import with explicit dependencies (the command and its tests both use this). Returns { code, result } on
 * success, { code: 1, error } on a validation, rendering or database failure.
 */
export async function runImport({
  file, csvText, db, audioDir, contentDir = null, supportedLocales = SPELLING_LOCALES,
  voices, baseClips = [], dryRun = false, synthesizer, encode, modelPath: modelPathFn,
  render, planClips, now, hooks, log = console.log, error = console.error,
}) {
  try {
    const text = csvText ?? fs.readFileSync(file, 'utf8');
    const result = await publishSpellingBank({
      db, csvText: text, supportedLocales, voices, audioDir, contentDir, baseClips,
      synthesizer, encode, modelPath: modelPathFn, render, planClips, now, dryRun, hooks, log,
    });
    report(result, { log });
    return { code: 0, result };
  } catch (err) {
    reportImportError(err, { error });
    return { code: 1, error: err };
  }
}

/** The operator command: open the configured database and audio directory, then import the file. */
export async function main(argv = process.argv.slice(2)) {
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
  // Validate before opening the database: an invalid file must not even create or migrate one.
  let csvText;
  try {
    csvText = fs.readFileSync(file, 'utf8');
    validateBank(csvText, SPELLING_LOCALES);
  } catch (err) {
    reportImportError(err, { error: console.error });
    return 1;
  }

  const config = loadConfig();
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
        csvText, db, audioDir: config.audioDir, contentDir: config.contentDir, voices,
        baseClips: () => collectClips({ contentDir: config.contentDir, voices }),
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
      csvText, db, audioDir: config.audioDir, contentDir: config.contentDir, voices,
      // collect the pack clips (and any content/spelling bank) only after the CSV itself validated
      baseClips: () => collectClips({ contentDir: config.contentDir, voices }),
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
