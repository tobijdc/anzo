// The renderer's and the content job's snapshot of the live database (scripts/render-audio/live-files.js): which
// course-root clips an open pre-store round or a live bank that was never re-imported still needs. A checkout reads the
// database directly, an installation takes a consistent copy as `anzo` (the check:integrity recipe), and a database that
// exists but cannot be read is an error — never an empty set, which would let a render prune those clips.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openDb, runMigrations } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import { normalizeText } from '../src/audio/clips.js';
import { buildManifest } from '../../scripts/render-audio/render.js';
import { readLiveLegacyFiles } from '../../scripts/render-audio/live-files.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-render-live-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const WORDS = [
  { word: 'Haus', exampleSentence: 'Das Haus ist alt.' },
  { word: 'Schule', exampleSentence: 'Die Schule ist groß.' },
];

/** An audio root with a clip per word and example sentence (normal and slow), one unrelated course clip, and the manifest. */
function audioFixture(name) {
  const dir = path.join(tmp, `audio-${name}`);
  const clips = [];
  const add = (speed, text) => {
    const file = `de/${createHash('sha1').update(`${speed}\u0000${text}`).digest('hex').slice(0, 16)}.mp3`;
    fs.mkdirSync(path.join(dir, 'de'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), Buffer.alloc(100, 7));
    clips.push({ track: 'de', speed, text: normalizeText(text), file });
    return file;
  };
  const expected = new Set();
  for (const { word, exampleSentence } of WORDS) {
    for (const speed of ['normal', 'slow']) for (const text of [word, exampleSentence]) expected.add(add(speed, text));
  }
  const unrelated = add('normal', 'Hallo, wie geht es dir?');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(buildManifest(clips, {}, {})));
  return { dir, expected, unrelated };
}

/**
 * A migrated database of the pre-store shape: live cards (never re-imported: no `spellingBankRevision`) and an open
 * round pinned to a `sha1:` revision of its own cards. Both still resolve their clips through the course root.
 */
function liveDatabase(name) {
  const dataDir = path.join(tmp, `data-${name}`);
  const db = openDb(dataDir);
  runMigrations(db);
  seedUsers(db);
  const userId = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').pluck().get();
  const card = (entry) => ({
    cardId: spellingCardId({ locale: 'de-AT', word: entry.word }), locale: 'de-AT', ...entry,
  });
  const live = card(WORDS[1]);
  const pinned = card(WORDS[0]);
  const now = '2026-09-01T08:00:00.000Z';
  db.prepare(`INSERT INTO spelling_cards (card_id, locale, word, example_sentence, category, created_at)
              VALUES (?, ?, ?, ?, 'Nomen', ?)`).run(live.cardId, live.locale, live.word, live.exampleSentence, now);
  db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, pinned_cards, started_at, prompt_secret) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(userId, `sha1:${'a'.repeat(40)}`, JSON.stringify([pinned.cardId]), JSON.stringify({ [pinned.cardId]: pinned }), now,
      '1'.repeat(64));
  db.pragma('journal_mode = DELETE'); // a plain file, so a test can copy it like the `.backup` step does
  db.close();
  return { dataDir, dbFile: path.join(dataDir, 'anzo.sqlite') };
}

/** A fake `sudo -n -u anzo …`: `on(step, args)` handles one call and may throw or return `{ status }`. */
function fakeExec(on) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    return on(args[3], args);
  };
  return { calls, exec };
}

const copyPathOf = (backupCommand) => String(backupCommand).slice(".backup '".length, -1);

describe('the live database snapshot for legacy clips', () => {
  it('a checkout with no database yet returns the empty set (a first render before the service started)', () => {
    const audio = audioFixture('absent');
    const dataDir = path.join(tmp, 'data-absent');
    fs.mkdirSync(dataDir, { recursive: true });
    expect(readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: tmp })).toEqual({ files: new Set(), source: 'absent' });
    // a first render on an installation without a database is an error, not an empty set
    const fake = fakeExec(() => { throw Object.assign(new Error('Command failed: sudo -n -u anzo sqlite3'), { stderr: 'sudo: a password is required' }); });
    expect(() => readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: '/opt/anzo', exec: fake.exec, copyGroupId: process.getgid() }))
      .toThrow(/cannot be read \(unable to open database file\) and a copy taken as anzo failed: .*password is required/);
  });

  it('a checkout reads the live database: an open pre-store round and a live bank keep their root clips', () => {
    const audio = audioFixture('checkout');
    const { dataDir, dbFile } = liveDatabase('checkout');
    const snapshot = readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: tmp, exec: () => { throw new Error('must not shell out'); } });
    expect(snapshot.source).toBe('live');
    expect([...snapshot.files].sort()).toEqual([...audio.expected].sort());
    expect(snapshot.files.has(audio.unrelated)).toBe(false);
    // the installed layout does not copy either when the account can read the database (the service user)
    expect(readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: '/opt/anzo', exec: () => { throw new Error('must not shell out'); } }))
      .toMatchObject({ source: 'live' });
    expect(fs.existsSync(dbFile)).toBe(true);
  });

  it('a database that exists but cannot be read in a checkout throws instead of returning an empty set', () => {
    const audio = audioFixture('corrupt');
    const dataDir = path.join(tmp, 'data-corrupt');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'anzo.sqlite'), 'this is not a database');
    expect(() => readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: tmp })).toThrow(/cannot read the live database .*anzo\.sqlite: file is not a database/);
  });

  it('an installation takes a consistent copy as anzo and removes it again', () => {
    const audio = audioFixture('copy');
    const live = liveDatabase('copy');
    const dataDir = path.join(tmp, 'data-installed'); // no database here: the direct open cannot work
    fs.mkdirSync(dataDir, { recursive: true });
    const allocated = {};
    const { calls, exec } = fakeExec((step, args) => {
      if (step === 'sqlite3' && String(args[5]).startsWith('.backup')) {
        const destination = copyPathOf(args[5]);
        fs.writeFileSync(destination, fs.readFileSync(live.dbFile)); // sqlite3 writes into the securely allocated file
        allocated.fileMode = fs.statSync(destination).mode & 0o777;
        allocated.dirMode = fs.statSync(path.dirname(destination)).mode & 0o7777;
        return undefined;
      }
      return undefined;
    });
    const snapshot = readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: '/opt/anzo', exec, copyGroupId: process.getgid() });
    expect(snapshot.source).toBe('copy');
    expect([...snapshot.files].sort()).toEqual([...audio.expected].sort());
    expect(calls[0].slice(0, 5)).toEqual(['sudo', '-n', '-u', 'anzo', 'sqlite3']);
    expect(calls[0][5]).toBe(path.join(dataDir, 'anzo.sqlite'));
    expect(calls[0][6]).toBe(`.backup '${copyPathOf(calls[0][6])}'`);
    expect(calls[1].slice(0, 6)).toEqual(['sudo', '-n', '-u', 'anzo', 'sqlite3', copyPathOf(calls[0][6])]);
    expect(calls[1][6]).toBe('PRAGMA journal_mode=DELETE;');
    const copy = copyPathOf(calls.find((c) => c[4] === 'sqlite3' && String(c[6]).startsWith('.backup'))[6]);
    expect(copy).toMatch(/^\/tmp\/anzo-integrity-\d+-\d+-[A-Za-z0-9_-]+\/anzo\.sqlite$/);
    expect(allocated.fileMode).toBe(0o660);
    expect(allocated.dirMode).toBe(0o2770);
    expect(fs.existsSync(path.dirname(copy))).toBe(false);
  });

  it('an installation reports a refused sudo, a non-zero exit, a copy that was never written and an unreadable copy', () => {
    const audio = audioFixture('failures');
    const live = liveDatabase('failures');
    const dataDir = path.join(tmp, 'data-failures-installed'); // no database here: it must come from the copy
    fs.mkdirSync(dataDir, { recursive: true });
    const run = (on) => {
      try {
        readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: '/opt/anzo', exec: fakeExec(on).exec, copyGroupId: process.getgid() });
      } catch (err) {
        return err.message; // names the database and the reason, never an empty set
      }
      throw new Error('the snapshot did not fail');
    };
    const db = path.join(dataDir, 'anzo.sqlite');
    // sudo refused (the developer account has no rule: install-ops.sh was not run, or the login is too old)
    const refused = run(() => { throw Object.assign(new Error('Command failed'), { stderr: 'sudo: a password is required' }); });
    expect(refused).toContain(db);
    expect(refused).toMatch(/password is required/);
    // the copy command failed on its own
    expect(run(() => ({ status: 1, stderr: 'Error: unable to open database file' })))
      .toMatch(/the backup copy .*exited with 1/);
    // the command answered 0 but no copy appeared
    expect(run((step, args) => {
      if (step === 'sqlite3' && String(args[5]).startsWith('.backup')) fs.rmSync(copyPathOf(args[5]));
      return undefined;
    })).toMatch(/the copy .* was not written/);
    // a copy that is not SQLite: the read fails, the copy is still removed
    const calls = [];
    let copy = null;
    const exec = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[3] === 'sqlite3' && String(args[5]).startsWith('.backup')) {
        copy = copyPathOf(args[5]);
        fs.writeFileSync(copy, 'not a database');
      }
    };
    let message = null;
    try {
      readLiveLegacyFiles({ dataDir, audioDir: audio.dir }, { rootDir: '/opt/anzo', exec, copyGroupId: process.getgid() });
    } catch (err) {
      message = err.message;
    }
    expect(message).toContain(db);
    expect(message).toMatch(/file is not a database/);
    expect(fs.existsSync(path.dirname(copy))).toBe(false);
    expect(fs.existsSync(live.dbFile)).toBe(true);
  });
});
