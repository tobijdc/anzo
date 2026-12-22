// Seed environment handling of the container entrypoint, kept separate so it can be tested without starting the server.
import fs from 'node:fs';
import os from 'node:os';

export const SEED_TMP = '/tmp/seed.local.json';

export class SeedError extends Error {}

const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Strict, canonical base64 (never echoes the value in an error). Throws SeedError on empty/whitespace/invalid input. */
export function decodeSeedBase64(value) {
  const text = String(value ?? '').trim();
  if (!text) throw new SeedError('ANZO_SEED_B64 is set but empty');
  if (text.length % 4 !== 0 || !STRICT_BASE64.test(text)) throw new SeedError('ANZO_SEED_B64 is not valid base64');
  const data = Buffer.from(text, 'base64');
  if (data.length === 0) throw new SeedError('ANZO_SEED_B64 is empty');
  // Reject non-canonical trailing bits, which Buffer.from silently accepts.
  if (data.toString('base64') !== text) throw new SeedError('ANZO_SEED_B64 is not canonical base64');
  return data;
}

/** Write a decoded seed to seedPath with mode 0600 (the container /tmp is a tmpfs). */
export function writeSeedFile(data, seedPath = SEED_TMP) {
  try {
    fs.writeFileSync(seedPath, data, { mode: 0o600 });
    fs.chmodSync(seedPath, 0o600);
  } catch (err) {
    throw new SeedError(`could not write ${seedPath}: ${err.code || err.message}`);
  }
  return seedPath;
}

/**
 * Apply ANZO_SEED_B64 to an environment: the key must be present with a valid base64 value (fail closed on an empty or
 * invalid value), is written to seedPath (0600), and the raw value is removed from env while ANZO_SEED_FILE is set.
 * A missing key returns false and leaves env untouched (no seed block; the server keeps its documented fallback).
 */
export function applySeedEnv(env, { seedPath = SEED_TMP } = {}) {
  if (!Object.prototype.hasOwnProperty.call(env, 'ANZO_SEED_B64')) return false;
  const data = decodeSeedBase64(env.ANZO_SEED_B64);
  writeSeedFile(data, seedPath);
  delete env.ANZO_SEED_B64;
  env.ANZO_SEED_FILE = seedPath;
  return true;
}


/**
 * Build the entrypoint's signal handler. A signal is forwarded to the active child as long as it is still
 * running. If no child is active (for example in the gap after the seed child exited and before the server is
 * spawned), the signal is translated into the conventional exit code 128 + signal number instead of being
 * swallowed; exit() terminates the process, so this never loops.
 */
export function createSignalForwarder({ getActiveChild, exit = (code) => process.exit(code) }) {
  return function forwardSignal(signal) {
    const child = getActiveChild();
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch { /* already gone */ }
      return;
    }
    exit(128 + (os.constants.signals[signal] ?? 0));
  };
}
