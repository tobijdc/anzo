// The migration runner: one transaction per file, and table rebuilds (`-- anzo:foreign-keys-off`) that never cascade.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/index.js';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-mig-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function migrationsDir(name, files) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  for (const [f, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), sql);
  return dir;
}
const BASE = {
  '001_base.sql': `CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT, old TEXT CHECK (old IN ('a')));
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE);
    INSERT INTO parent VALUES (1, 'p', 'a'); INSERT INTO child VALUES (10, 1), (11, 1);`,
};
const REBUILD = `CREATE TABLE parent_new (id INTEGER PRIMARY KEY, name TEXT);
  INSERT INTO parent_new SELECT id, name FROM parent; DROP TABLE parent; ALTER TABLE parent_new RENAME TO parent;`;
const open = () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  return db;
};

/** A migration runner on its own connection in its own thread, waiting with its sibling before either opens SQLite. */
function migrationWorker(dataDir, dir, barrier) {
  const worker = new Worker(new URL('./fixtures/migration-worker.js', import.meta.url), {
    workerData: { dataDir, dir, barrier },
  });
  const ready = new Promise((resolve, reject) => {
    worker.once('message', (message) => (message.ready ? resolve() : reject(new Error(`unexpected message ${JSON.stringify(message)}`))));
    worker.once('error', reject);
  });
  const finished = new Promise((resolve, reject) => {
    worker.on('message', (message) => { if (message.phase === 'done') resolve(message); });
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`migration worker exited with ${code}`)); });
  });
  return { worker, ready, finished };
}

describe('migration runner', () => {
  it('a rebuild marked anzo:foreign-keys-off keeps every child row, and foreign keys are on again afterwards', () => {
    const db = open();
    runMigrations(db, migrationsDir('ok', { ...BASE, '002_rebuild.sql': `-- anzo:foreign-keys-off\n${REBUILD}` }));
    expect(db.prepare('SELECT COUNT(*) FROM child').pluck().get()).toBe(2);
    expect(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all('parent')).toEqual(['id', 'name']);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('SELECT version FROM schema_migrations').pluck().all()).toEqual([1, 2]);
  });

  it('the same rebuild without the marker would cascade (why the marker exists)', () => {
    const db = open();
    runMigrations(db, migrationsDir('cascade', { ...BASE, '002_rebuild.sql': REBUILD }));
    expect(db.prepare('SELECT COUNT(*) FROM child').pluck().get()).toBe(0);
  });

  it('a rebuild that leaves a broken reference is rolled back and not recorded', () => {
    const db = open();
    const dir = migrationsDir('broken', {
      ...BASE,
      '002_rebuild.sql': `-- anzo:foreign-keys-off\n${REBUILD}\nDELETE FROM parent;`,
    });
    expect(() => runMigrations(db, dir)).toThrow(/foreign key check failed/);
    expect(db.prepare('SELECT COUNT(*) FROM parent').pluck().get()).toBe(1);
    expect(db.prepare('SELECT version FROM schema_migrations').pluck().all()).toEqual([1]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('two concurrent starters on a brand-new file database both finish and apply each migration once', async () => {
    const dir = migrationsDir('concurrent', {
      // A first migration slow enough that both starters read the applied set before either commits it.
      '001_one.sql': `CREATE TABLE one (id INTEGER PRIMARY KEY);
        CREATE TABLE filler (id INTEGER PRIMARY KEY);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000)
        INSERT INTO filler SELECT i FROM n;
        INSERT INTO one VALUES (1);`,
      '002_two.sql': 'CREATE TABLE two (id INTEGER PRIMARY KEY); INSERT INTO two VALUES (2);',
      '003_three.sql': 'CREATE TABLE three (id INTEGER PRIMARY KEY); INSERT INTO three VALUES (3);',
    });
    const dataDir = path.join(tmp, 'concurrent-data');
    fs.mkdirSync(dataDir);
    // Both workers wait on this barrier immediately before openDb, so the fresh-file WAL switch is contended too,
    // not only the migration transaction that follows it.
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const first = migrationWorker(dataDir, dir, barrier.buffer);
    const second = migrationWorker(dataDir, dir, barrier.buffer);
    try {
      await Promise.all([first.ready, second.ready]);
      Atomics.store(barrier, 0, 2);
      Atomics.notify(barrier, 0);
      const [a, b] = await Promise.all([first.finished, second.finished]);
      expect([a, b].map((result) => result.error)).toEqual([undefined, undefined]);
      expect([a, b].map((result) => result.journal)).toEqual(['wal', 'wal']);

      const applied = [...a.applied, ...b.applied].sort();
      expect(applied).toEqual(['001_one.sql', '002_two.sql', '003_three.sql']);
      expect(new Set(applied).size).toBe(applied.length);

      const db = new Database(path.join(dataDir, 'anzo.sqlite'), { readonly: true });
      try {
        expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all()).toEqual([1, 2, 3]);
        for (const table of ['one', 'two', 'three']) {
          expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(1);
        }
        expect(db.prepare('SELECT COUNT(*) FROM filler').pluck().get()).toBe(200000);
      } finally {
        db.close();
      }
    } finally {
      await Promise.all([first.worker.terminate(), second.worker.terminate()]);
    }
  });
});

describe('the shipped migrations', () => {
  it('have one file per number, and a fresh database applies each exactly once and a second run nothing', () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /\.sql$/.test(f));
    // Two files sharing a number silently shadow each other: the runner records the number, so only the first runs.
    const byNumber = new Map();
    for (const f of files) {
      const version = parseInt(f, 10);
      byNumber.set(version, [...(byNumber.get(version) ?? []), f]);
    }
    expect([...byNumber].filter(([, same]) => same.length > 1)).toEqual([]);

    const ordered = [...files].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    const db = open();
    expect(runMigrations(db)).toEqual(ordered);
    expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all())
      .toEqual(ordered.map((f) => parseInt(f, 10)));
    expect(runMigrations(db)).toEqual([]);
  });
});
