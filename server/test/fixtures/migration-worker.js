// One migration runner in its own thread, so a test can start two of them on the same file-backed database.
// It opens first, announces readiness, and runs only when the test says go, so both runners really start together.
import { parentPort, workerData } from 'node:worker_threads';
import { openDb, runMigrations } from '../../src/db/index.js';

const db = openDb(workerData.dataDir);
parentPort.postMessage({ ready: true });
parentPort.once('message', (message) => {
  if (message !== 'go') throw new Error(`unexpected worker message ${message}`);
  try {
    parentPort.postMessage({ ok: true, applied: runMigrations(db, workerData.dir) });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error.message });
  } finally {
    db.close();
  }
});
