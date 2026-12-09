// Which course-root clips an open pre-store spelling round or a live bank that was never re-imported still needs
// (`legacyAudioFiles` in server/src/audio/manifest.js), read from the live database. The course renderer and the content
// job both call this, and both run as the developer account: on an installation `data/` is `anzo:anzo 750`, so the
// database is read from a WAL-safe `.backup` copy taken as `anzo` with exactly the recipe `npm run check:integrity` uses
// (scripts/check-integrity.js; the two argument lists are in deploy/anzo-jobs.sudoers). Never an empty set on failure:
// keeping nothing would let the next course render prune the root clips an open round still hears. See
// docs/developer/audio.md (*Upgrading*) and docs/developer/operations.md (*Privilege model*).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { openDbReadOnly } from '../../server/src/db/index.js';
import { legacyAudioFiles } from '../../server/src/audio/manifest.js';

/** The installed layout, whose data/ belongs to `anzo` (scripts/install-system.sh). */
export const INSTALLED_ROOT = '/opt/anzo';

const defaultExec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' });

/** The underlying reason of a failed command or query: sudo's own message when it has one. */
function reasonOf(err) {
  if (!err) return 'no reason given';
  return String(err.stderr ?? '').trim() || err.message || String(err);
}

/** A command of the copy recipe answers 0 (execFileSync returns its stdout) or names its exit status. */
function statusOf(result) {
  if (typeof result === 'number') return result;
  if (result && typeof result === 'object' && typeof result.status === 'number') return result.status;
  return 0;
}

function runStep(what, fn) {
  let result;
  try {
    result = fn();
  } catch (err) {
    throw new Error(`${what}: ${reasonOf(err)}`);
  }
  if (statusOf(result) !== 0) throw new Error(`${what}: exited with ${statusOf(result)}`);
}

/**
 * On /opt/anzo the developer account cannot open data/: take the same consistent copy check-integrity takes and read
 * that. Any failure (sudo refused, a non-zero exit, a missing or empty copy, a copy that is not SQLite) names the
 * database and the reason; the copy is removed in every case.
 */
function readFromCopy({ dbFile, audioDir, directError, log, exec }) {
  let copy = null;
  const sqlite = (...args) => exec('sudo', ['-n', '-u', 'anzo', 'sqlite3', ...args]);
  const rm = (...args) => exec('sudo', ['-n', '-u', 'anzo', 'rm', ...args]);
  try {
    let allocation;
    runStep(`a secure temporary copy path for ${dbFile}`, () => {
      allocation = exec('sudo', ['-n', '-u', 'anzo', 'mktemp', '--suffix=.sqlite', `/tmp/anzo-integrity-${process.pid}-${Date.now()}-XXXXXX`]);
      return allocation;
    });
    copy = String(allocation).trim();
    if (!copy) throw new Error('mktemp returned no path');
    runStep(`the backup copy of ${dbFile}`, () => sqlite(dbFile, `.backup '${copy}'`));
    if (!fs.existsSync(copy)) throw new Error(`the copy ${copy} was not written`);
    if (!fs.statSync(copy).size) throw new Error(`the copy ${copy} is empty`);
    // A plain rollback-journal file: opening it read-only then leaves no -wal/-shm behind.
    runStep(`the rollback journal of ${copy}`, () => sqlite(copy, 'PRAGMA journal_mode=DELETE;'));
    let files;
    try {
      const db = new Database(copy, { readonly: true, fileMustExist: true });
      try {
        files = legacyFilesFrom(db, audioDir);
      } finally {
        db.close();
      }
    } catch (err) {
      throw new Error(`the copy ${copy} cannot be read: ${reasonOf(err)}`);
    }
    log?.(`preserving legacy audio: read ${dbFile} from a consistent copy taken as anzo`);
    return { files, source: 'copy' };
  } catch (err) {
    throw new Error(`${dbFile} cannot be read (${reasonOf(directError)}) and a copy taken as anzo failed: ${reasonOf(err)}`);
  } finally {
    if (copy) {
      try {
        rm('-f', copy, `${copy}-wal`, `${copy}-shm`);
      } catch (err) {
        log?.(`could not remove the database copy ${copy}: ${reasonOf(err)}`);
      }
    }
  }
}

/** The legacy files of an open database; a corrupt file fails the probe instead of looking like an empty database. */
function legacyFilesFrom(db, audioDir) {
  db.prepare('SELECT count(*) FROM sqlite_master').pluck().get();
  return legacyAudioFiles(db, { audioDir });
}

/**
 * @param {{ dataDir: string, audioDir: string }} paths
 * @param {{ rootDir?: string, log?: (message: string) => void, exec?: Function }} [options] `exec(cmd, args)` throws or
 *   names a non-zero exit; injectable so tests never shell out.
 * @returns {{ files: Set<string>, source: 'live'|'copy'|'absent' }} `absent` only for a database that does not exist yet
 *   in a checkout (a first render before the service ever started).
 */
export function readLiveLegacyFiles({ dataDir, audioDir } = {}, { rootDir = process.env.ANZO_ROOT || process.cwd(), log = null, exec = defaultExec } = {}) {
  // A caller without a data dir has no database to read at all (no installation, no checkout `data/`).
  if (!dataDir) return { files: new Set(), source: 'absent' };
  const dbFile = path.join(dataDir, 'anzo.sqlite');
  const installed = path.resolve(String(rootDir)) === INSTALLED_ROOT;

  let directError = null;
  try {
    const db = openDbReadOnly(dataDir);
    try {
      return { files: legacyFilesFrom(db, audioDir), source: 'live' };
    } finally {
      db.close();
    }
  } catch (err) {
    directError = err;
  }

  if (!installed) {
    if (!fs.existsSync(dbFile)) return { files: new Set(), source: 'absent' };
    throw new Error(`cannot read the live database ${dbFile}: ${reasonOf(directError)}`);
  }
  return readFromCopy({ dbFile, audioDir, directError, log, exec });
}
