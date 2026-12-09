// SQLite handle (better-sqlite3, WAL) and the numbered-SQL migration runner.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const BUSY_TIMEOUT_MS = 5000;
const WAL_RETRY_STEP_MS = 10;
const WAL_CONTENTION = /^SQLITE_(BUSY|LOCKED)(_|$)/;
const walRetryCell = new Int32Array(new SharedArrayBuffer(4));

/** Switch to WAL. A concurrent mode change can answer SQLITE_BUSY without invoking the busy handler, so retry only that contention. */
function enableWal(db) {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      if (!WAL_CONTENTION.test(error.code ?? '') || Date.now() >= deadline) throw error;
      Atomics.wait(walRetryCell, 0, 0, WAL_RETRY_STEP_MS);
    }
  }
}

export function openDb(dataDir, { fileMustExist = false } = {}) {
  if (!fileMustExist) fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'anzo.sqlite'), { fileMustExist });
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  enableWal(db);
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  return db;
}

export function openDbReadOnly(dataDir) {
  return new Database(path.join(dataDir, 'anzo.sqlite'), { readonly: true, fileMustExist: true });
}

/** Open an in-memory database with migrations applied (tests). */
export function openMemoryDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

/** A migration that rebuilds a table other tables reference marks itself with this line (see FK_OFF in runMigrations). */
export const FK_OFF_MARKER = /^--\s*anzo:foreign-keys-off\s*$/m;

/**
 * Apply every NNN_name.sql in migrations/ not yet recorded in schema_migrations, in order, each in one transaction.
 * The transaction takes the write lock before it checks the version, so two processes starting together apply each
 * file once and the later one simply observes it recorded. A file containing the line `-- anzo:foreign-keys-off` (a
 * table rebuild: create new, copy, DROP old, rename) runs with foreign keys switched off — they cannot be switched
 * inside a transaction, and with them on, dropping `users` would cascade-delete every child row — and must leave
 * `PRAGMA foreign_key_check` empty, or it is rolled back.
 */
export function runMigrations(db, dir = MIGRATIONS_DIR) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const done = [];
  for (const file of files) {
    const version = parseInt(file, 10);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const fkOff = FK_OFF_MARKER.test(sql);
    const fkWasOn = db.pragma('foreign_keys', { simple: true }) === 1;
    if (fkOff && fkWasOn) db.pragma('foreign_keys = OFF');
    let appliedHere = false;
    try {
      // `.immediate()` takes the write lock first: the version check below sees what another starter committed, and
      // a file that is already recorded applies nothing. DDL, the check and the version row share this transaction.
      db.transaction(() => {
        if (db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
        db.exec(sql);
        if (fkOff) {
          const broken = db.pragma('foreign_key_check');
          if (broken.length) throw new Error(`${file}: foreign key check failed: ${JSON.stringify(broken.slice(0, 5))}`);
        }
        db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
        appliedHere = true;
      }).immediate();
    } finally {
      if (fkOff && fkWasOn) db.pragma('foreign_keys = ON');
    }
    if (appliedHere) done.push(file);
  }
  return done;
}
