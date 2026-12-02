// One migration runner in its own thread, so a test can start two of them on the same file-backed database.
// It announces readiness, then waits on the test's shared barrier before opening, so both starters reach openDb
// (including its WAL pragma) together rather than synchronizing only after both connections already exist.
import { parentPort, workerData } from 'node:worker_threads';
import { openDb, runMigrations } from '../../src/db/index.js';

const barrier = new Int32Array(workerData.barrier);
Atomics.add(barrier, 0, 1);
Atomics.notify(barrier, 0);
parentPort.postMessage({ ready: true });
while (Atomics.load(barrier, 0) < 2) Atomics.wait(barrier, 0, 1, 50);

let db;
try {
  db = openDb(workerData.dataDir);
  const journal = db.pragma('journal_mode', { simple: true });
  parentPort.postMessage({ phase: 'done', ok: true, journal, applied: runMigrations(db, workerData.dir) });
} catch (error) {
  parentPort.postMessage({ phase: 'done', ok: false, error: error.message });
} finally {
  db?.close();
}
