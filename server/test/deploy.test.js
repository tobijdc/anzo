// deploy/ holds templates: scripts/ops/render-deploy.sh fills in the developer account (ANZO_DEV_USER, default anzo-dev),
// its group and home; scripts/install-ops.sh installs what it renders. No account name is written into the templates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { openDb, runMigrations } from '../src/db/index.js';
import { readLiveLegacyFiles } from '../../scripts/render-audio/live-files.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-deploy-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const me = os.userInfo();
const render = (env) => execFileSync('bash', [path.join(root, 'scripts/ops/render-deploy.sh'), path.join(tmp, 'out')],
  { encoding: 'utf8', env: { ...process.env, ...env } }).trim();

function parseSudoers(text) {
  const logical = text.replace(/\\\n[ \t]*/g, ' ');
  return logical.split('\n').flatMap((line) => {
    const match = line.match(/^(\S+) ALL=\(([^)]+)\) NOPASSWD: (?:NOSETENV: )?(.*)$/);
    if (!match) return [];
    return match[3].split(/,\s*(?=\/)/).map((commandSpec) => {
      const split = commandSpec.trim().search(/\s/);
      return { user: match[1], runas: match[2], command: split < 0 ? commandSpec.trim() : commandSpec.trim().slice(0, split), args: split < 0 ? '' : commandSpec.trim().slice(split).trim().replace(/\\=/g, '=') };
    });
  });
}

function policyAllows(rules, invocation) {
  const args = invocation.slice(1);
  if (args[0] !== '-n' || args[1] !== '-u') return false;
  const runas = args[2];
  const command = args[3].startsWith('/') ? args[3] : `/usr/bin/${args[3]}`;
  const actualArgs = args.slice(4);
  return rules.some((rule) => {
    if (rule.user !== me.username || rule.runas !== runas || rule.command !== command) return false;
    const expected = rule.args.split(' ');
    if (expected[1] === '.backup' || expected[1] === 'PRAGMA') expected.splice(1, expected.length - 1, expected.slice(1).join(' '));
    if (expected.length !== actualArgs.length) return false;
    return expected.every((pattern, index) => {
      const value = actualArgs[index];
      const wildcard = pattern.indexOf('*');
      return wildcard < 0 ? pattern === value
        : value.startsWith(pattern.slice(0, wildcard)) && value.endsWith(pattern.slice(wildcard + 1));
    });
  });
}

describe('deploy templates', () => {
  it('name no account: the developer account is a placeholder', () => {
    for (const f of fs.readdirSync(path.join(root, 'deploy'))) {
      const text = fs.readFileSync(path.join(root, 'deploy', f), 'utf8');
      expect(text, f).not.toMatch(/^(User|Group)=(?!anzo$|root$|@DEV_)/m);
      expect(text, f).not.toMatch(/\/home\/[a-z]/);
    }
    const rules = parseSudoers(fs.readFileSync(path.join(root, 'deploy/anzo-jobs.sudoers'), 'utf8'));
    expect(rules.filter(({ runas }) => runas === 'root').map(({ command, args }) => ({ command, args }))).toEqual([
      { command: '/usr/bin/systemctl', args: 'reload anzo' },
      { command: '/usr/bin/systemctl', args: 'restart anzo' },
    ]);
    expect(rules.filter(({ runas }) => runas === 'anzo').map(({ command, args }) => ({ command, args }))).toEqual([
      { command: '/usr/bin/sqlite3', args: "/opt/anzo/data/anzo.sqlite .backup '/tmp/anzo-integrity-*'" },
      { command: '/usr/bin/sqlite3', args: '/tmp/anzo-integrity-* PRAGMA journal_mode=DELETE;' },
      { command: '/usr/bin/sqlite3', args: '-readonly *' },
      { command: '/usr/bin/node', args: '/opt/anzo/scripts/spelling/import.js --stdin' },
      { command: '/usr/bin/node', args: '/opt/anzo/scripts/spelling/import.js --stdin --dry-run' },
    ]);
    expect(rules.every(({ runas }) => runas === 'root' || runas === 'anzo')).toBe(true);
  });

  it('the installed spelling import authorizes only its two worker invocations', () => {
    const rules = parseSudoers(fs.readFileSync(path.join(root, 'deploy/anzo-jobs.sudoers'), 'utf8'));
    expect(rules.filter(({ runas, command }) => runas === 'anzo' && command === '/usr/bin/node'))
      .toEqual([
        { user: '@DEV_USER@', runas: 'anzo', command: '/usr/bin/node', args: '/opt/anzo/scripts/spelling/import.js --stdin' },
        { user: '@DEV_USER@', runas: 'anzo', command: '/usr/bin/node', args: '/opt/anzo/scripts/spelling/import.js --stdin --dry-run' },
      ]);
  });

  it('authorizes the observed live database snapshot commands against the rendered policy', () => {
    render({ ANZO_DEV_USER: me.username });
    const rules = parseSudoers(fs.readFileSync(path.join(tmp, 'out/anzo-jobs.sudoers'), 'utf8'));
    const sourceDir = path.join(tmp, 'source-data');
    const db = openDb(sourceDir);
    runMigrations(db);
    db.close();
    const source = path.join(sourceDir, 'anzo.sqlite');
    const bin = path.join(tmp, 'fake-bin');
    fs.mkdirSync(bin);
    const capture = path.join(tmp, 'sudo-argv.tsv');
    const fakeSudo = path.join(bin, 'sudo');
    fs.writeFileSync(fakeSudo, '#!/bin/sh\nprintf \'%s\\t\' "$@" >> "$ANZO_CAPTURE"\nprintf \'\\n\' >> "$ANZO_CAPTURE"\nshift 3\nif [ "$2" = "/opt/anzo/data/anzo.sqlite" ]; then set -- "$1" "$ANZO_SOURCE_DB" "$3"; fi\nexec "$@"\n');
    fs.chmodSync(fakeSudo, 0o755);
    const previous = { path: process.env.PATH, capture: process.env.ANZO_CAPTURE, source: process.env.ANZO_SOURCE_DB };
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.ANZO_CAPTURE = capture;
    process.env.ANZO_SOURCE_DB = source;
    try {
      const result = readLiveLegacyFiles({ dataDir: '/opt/anzo/data', audioDir: tmp },
        { rootDir: '/opt/anzo', copyGroupId: process.getgid() });
      expect(result.source).toBe('copy');
      const invocations = fs.readFileSync(capture, 'utf8').trim().split('\n').map((line) => ['sudo', ...line.split('\t').filter((arg) => arg !== '')]);
      expect(invocations).toHaveLength(2);
      expect(invocations.every((call) => policyAllows(rules, call))).toBe(true);
      expect(policyAllows(rules, [...invocations[0], '--unexpected'])).toBe(false);
    } finally {
      if (previous.path === undefined) delete process.env.PATH; else process.env.PATH = previous.path;
      if (previous.capture === undefined) delete process.env.ANZO_CAPTURE; else process.env.ANZO_CAPTURE = previous.capture;
      if (previous.source === undefined) delete process.env.ANZO_SOURCE_DB; else process.env.ANZO_SOURCE_DB = previous.source;
    }
  });

  it('render for ANZO_DEV_USER: every placeholder filled, the user, its group and its home', () => {
    expect(render({ ANZO_DEV_USER: me.username })).toBe(me.username);
    const out = path.join(tmp, 'out');
    expect(fs.readdirSync(out).sort()).toEqual(fs.readdirSync(path.join(root, 'deploy')).sort());
    for (const f of fs.readdirSync(out)) expect(fs.readFileSync(path.join(out, f), 'utf8'), f).not.toContain('@DEV_');
    const job = fs.readFileSync(path.join(out, 'anzo-content-job.service'), 'utf8');
    const group = execFileSync('id', ['-gn', me.username], { encoding: 'utf8' }).trim();
    expect(job).toContain(`User=${me.username}\nGroup=${group}\n`);
    expect(job).toContain(`Environment=HOME=${me.homedir}`);
    expect(fs.readFileSync(path.join(out, 'anzo-jobs.sudoers'), 'utf8')).toMatch(new RegExp(`^${me.username} ALL=\\(root\\)`, 'm'));
  });

  it('an account that does not exist is refused', () => {
    expect(() => render({ ANZO_DEV_USER: 'no-such-account-x9' })).toThrow();
  });

  it('the account comes from the environment, else .env, else anzo-dev', () => {
    const lib = path.join(root, 'scripts/lib/dev-user.sh');
    const envFile = path.join(tmp, 'env');
    const ask = (env, file) => execFileSync('bash', ['-c', `source "${lib}"; anzo_dev_user "${file}"`], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } }).trim();
    fs.writeFileSync(envFile, 'PORT=3000\nANZO_DEV_USER="builder"\n');
    expect(ask({ ANZO_DEV_USER: 'first' }, envFile)).toBe('first');
    expect(ask({}, envFile)).toBe('builder');
    expect(ask({}, path.join(tmp, 'missing'))).toBe('anzo-dev');
  });
});
