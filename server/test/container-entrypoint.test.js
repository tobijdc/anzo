// Container entrypoint: seed env handling (fail-closed) and child exit/signal passthrough.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applySeedEnv, createSignalForwarder, decodeSeedBase64, SEED_TMP, SeedError } from '../../docker/entrypoint-lib.js';
import { loadConfig } from '../src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-deploy-entrypoint-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const seedJson = JSON.stringify({
  accounts: [{ username: 'smoke', password: 'smoke-pw', role: 'child', displayName: 'Smoke', courses: ['en'] }],
});
const seedBase64 = Buffer.from(seedJson, 'utf8').toString('base64');

describe('seed environment', () => {
  it('writes a valid seed to a 0600 file, sets ANZO_SEED_FILE and removes the raw value', () => {
    const target = path.join(tmp, 'seed.local.json');
    const env = { ANZO_SEED_B64: seedBase64, OTHER: 'x' };
    expect(applySeedEnv(env, { seedPath: target })).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(target, 'utf8')).toBe(seedJson);
    expect(env).toEqual({ OTHER: 'x', ANZO_SEED_FILE: target });
    expect('ANZO_SEED_B64' in env).toBe(false);
  });

  it('leaves env untouched and returns false when the key is absent', () => {
    const env = { ANZO_SEED_FILE: '/existing.json' };
    expect(applySeedEnv(env, { seedPath: path.join(tmp, 'unused.json') })).toBe(false);
    expect(env).toEqual({ ANZO_SEED_FILE: '/existing.json' });
    expect(fs.existsSync(path.join(tmp, 'unused.json'))).toBe(false);
  });

  it('fails closed on present but empty, whitespace or invalid base64 without writing a file', () => {
    const target = path.join(tmp, 'invalid.json');
    for (const value of ['', '   ', '\t\n', 'not-base64!!!', 'YQ', 'YR==']) {
      const env = { ANZO_SEED_B64: value };
      expect(() => applySeedEnv(env, { seedPath: target }), JSON.stringify(value)).toThrow(SeedError);
      expect(env.ANZO_SEED_B64).toBe(value);
      expect('ANZO_SEED_FILE' in env).toBe(false);
      expect(fs.existsSync(target)).toBe(false);
    }
    expect(() => decodeSeedBase64('')).toThrow(SeedError);
    expect(() => decodeSeedBase64('   ')).toThrow(/empty/);
    expect(() => decodeSeedBase64('not-base64!!!')).toThrow(/not valid base64/);
    expect(SEED_TMP).toBe('/tmp/seed.local.json');
  });
});

describe('signal forwarding helper', () => {
  it('forwards SIGTERM/SIGINT to the running child without exiting', () => {
    const kills = [];
    const exits = [];
    const child = { exitCode: null, signalCode: null, kill: (signal) => kills.push(signal) };
    const forward = createSignalForwarder({ getActiveChild: () => child, exit: (code) => exits.push(code) });
    forward('SIGTERM');
    forward('SIGINT');
    expect(kills).toEqual(['SIGTERM', 'SIGINT']);
    expect(exits).toEqual([]);
  });

  it('exits with 128 + signal number when no child is active (between seed exit and server spawn)', () => {
    const exits = [];
    const forward = createSignalForwarder({ getActiveChild: () => null, exit: (code) => exits.push(code) });
    forward('SIGTERM');
    forward('SIGINT');
    expect(exits).toEqual([143, 130]);
  });

  it('exits instead of signalling an already finished child', () => {
    const kills = [];
    const exits = [];
    const child = { exitCode: 0, signalCode: null, kill: (signal) => kills.push(signal) };
    const forward = createSignalForwarder({ getActiveChild: () => child, exit: (code) => exits.push(code) });
    forward('SIGTERM');
    expect(kills).toEqual([]);
    expect(exits).toEqual([143]);
  });
});

describe('entrypoint process', () => {
  const app = path.join(tmp, 'fake-app');
  const marker = path.join(tmp, 'server-started');
  const envBase = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    ANZO_DOTENV: '0',
    FAKE_SERVER_MARKER: marker,
  };

  beforeAll(() => {
    fs.mkdirSync(path.join(app, 'docker'), { recursive: true });
    fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(app, 'server', 'src'), { recursive: true });
    fs.writeFileSync(path.join(app, 'package.json'), '{"type":"module"}\n');
    for (const file of ['entrypoint.js', 'entrypoint-lib.js']) {
      fs.copyFileSync(path.join(REPO, 'docker', file), path.join(app, 'docker', file));
    }
    fs.writeFileSync(path.join(app, 'scripts', 'seed-users.js'), "console.log('fake seed ran');\n");
    fs.writeFileSync(path.join(app, 'server', 'src', 'index.js'), `
import fs from 'node:fs';
const mode = process.env.FAKE_SERVER_MODE;
if (process.env.FAKE_SERVER_MARKER) fs.writeFileSync(process.env.FAKE_SERVER_MARKER, JSON.stringify({
  seedFile: process.env.ANZO_SEED_FILE ?? null,
  seedB64: Object.prototype.hasOwnProperty.call(process.env, 'ANZO_SEED_B64'),
}));
if (mode === 'exit3') process.exit(3);
if (mode === 'signal') process.kill(process.pid, 'SIGKILL');
process.on('SIGTERM', () => process.exit(7));
setTimeout(() => {}, 60_000);
process.stdout.write('FAKE_SERVER_READY\\n');
`);
  });

  function run(args, env = {}, { keepAlive = false } = {}) {
    const child = spawn(process.execPath, [path.join(app, 'docker', 'entrypoint.js'), ...args], {
      cwd: app, env: { ...envBase, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
    return { child, closed, output: () => ({ stdout, stderr }) };
  }

  it('exits 1 on empty, whitespace or invalid ANZO_SEED_B64 and never starts the seed or the server', async () => {
    for (const value of ['', '   ', 'not-base64!!!']) {
      fs.rmSync(marker, { force: true });
      const proc = run([], { ANZO_SEED_B64: value, FAKE_SERVER_MODE: 'wait' });
      const { code } = await proc.closed;
      expect(code, JSON.stringify(value)).toBe(1);
      expect(proc.output().stderr).toMatch(/\[entrypoint\] ANZO_SEED_B64/);
      expect(proc.output().stdout).not.toContain('fake seed ran');
      expect(fs.existsSync(marker)).toBe(false);
    }
  });

  it('passes a child exit code through and keeps the environment without ANZO_SEED_FILE when no key is set', async () => {
    fs.rmSync(marker, { force: true });
    const proc = run([], { FAKE_SERVER_MODE: 'exit3' });
    const { code, signal } = await proc.closed;
    expect(signal).toBeNull();
    expect(code).toBe(3);
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ seedFile: null, seedB64: false });
  });

  it('passes a child killed by a signal through as 128 + signal', async () => {
    const proc = run([], { FAKE_SERVER_MODE: 'signal' });
    const { code, signal } = await proc.closed;
    expect(signal).toBeNull();
    expect(code).toBe(137);
  });

  it('forwards SIGTERM to the server child and passes its exit code through', async () => {
    fs.rmSync(marker, { force: true });
    const proc = run([], { FAKE_SERVER_MODE: 'wait' });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fake server did not become ready')), 5000);
      const check = () => {
        if (proc.output().stdout.includes('FAKE_SERVER_READY')) { clearTimeout(timer); resolve(); }
        else setTimeout(check, 10);
      };
      check();
    });
    proc.child.kill('SIGTERM');
    const { code, signal } = await proc.closed;
    expect(signal).toBeNull();
    expect(code).toBe(7);
  });
});

describe('SESSION_SECRET placeholders', () => {
  it('rejects change-me and CHANGE_ME placeholders case-insensitively in production', () => {
    for (const value of ['change-me-to-96-hex-characters', 'CHANGE_ME_session_secret_at_least_32_characters', 'Change-Me-123456789012345678901234567890']) {
      expect(() => loadConfig({ NODE_ENV: 'production', SESSION_SECRET: value }), value).toThrow(/SESSION_SECRET/);
    }
    expect(loadConfig({ NODE_ENV: 'production', SESSION_SECRET: 'a'.repeat(96) }).sessionSecret).toBe('a'.repeat(96));
  });
});
