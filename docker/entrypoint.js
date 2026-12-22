#!/usr/bin/env node
// Container entrypoint: optional ANZO_SEED_B64 -> /tmp/seed.local.json (0600), then `npm run seed` for a seed file,
// then the server. Both children are started without a shell; signals and the exit code are passed through
// (a signal received while no child is active exits with 128 + signal number instead of being swallowed).
// ANZO_SEED_B64 is fail-closed: a present key that is empty, whitespace or invalid aborts (exit 1) and the server is
// not started. A missing key skips the seed block (the server falls back to config/seed.example.json as documented).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applySeedEnv, createSignalForwarder, SEED_TMP } from './entrypoint-lib.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

function fail(message) {
  console.error(`[entrypoint] ${message}`);
  process.exit(1);
}

try {
  applySeedEnv(process.env);
} catch (err) {
  fail(err.message);
}

let activeChild = null;
const forwardSignal = createSignalForwarder({ getActiveChild: () => activeChild });
process.on('SIGTERM', () => forwardSignal('SIGTERM'));
process.on('SIGINT', () => forwardSignal('SIGINT'));

function runNode(scriptPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [scriptPath], { cwd: APP_ROOT, stdio: 'inherit', env: process.env });
    activeChild = child;
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (activeChild === child) activeChild = null;
      resolve({ code, signal });
    });
  });
}

const configuredSeed = process.env.ANZO_SEED_FILE;
const localSeed = path.join(APP_ROOT, 'config', 'seed.local.json');
const seedPath = configuredSeed || localSeed;
if (configuredSeed || fs.existsSync(localSeed)) {
  if (!fs.existsSync(seedPath)) fail(`seed file ${seedPath} does not exist`);
  let result;
  try {
    result = await runNode(path.join(APP_ROOT, 'scripts', 'seed-users.js'));
  } catch (err) {
    fail(`could not run scripts/seed-users.js: ${err.message}`);
  }
  if (result.signal || result.code !== 0) {
    console.error(`[entrypoint] seed failed (${result.signal || `exit ${result.code}`}); not starting the server`);
    process.exit(1);
  }
}

let server;
try {
  server = spawn(NODE, [path.join(APP_ROOT, 'server', 'src', 'index.js')], {
    cwd: APP_ROOT, stdio: 'inherit', env: process.env,
  });
} catch (err) {
  fail(`could not start the server: ${err.message}`);
}
activeChild = server;
server.once('error', (err) => {
  console.error(`[entrypoint] server failed to start: ${err.message}`);
  process.exit(1);
});
server.once('close', (code, signal) => {
  if (activeChild === server) activeChild = null;
  if (signal) process.exit(128 + (os.constants.signals[signal] ?? 0));
  process.exit(code ?? 0);
});
