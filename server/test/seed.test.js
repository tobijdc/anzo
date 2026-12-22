// Seed file spelling fields (spellingCategories, showClue): parsing, validation, DB columns and pre-030/pre-032 schemas.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { openMemoryDb, runMigrations } from '../src/db/index.js';
import { checkSeedAccount } from '../src/lib/courses.js';
import { parseSeed, seedProblems } from '../src/lib/seed.js';
import { seedUsers, spellingScopeOf, SPELLING_SCOPE_BYTES, SPELLING_SCOPE_MAX } from '../src/lib/users.js';
import { migrationFixture } from './migration-files.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../src/db/migrations');
const manifest = JSON.parse(fs.readFileSync(path.resolve(here, '../../content/packs/manifest.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-seed-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const account = (extra = {}) => ({
  username: 'kind', password: 'test', role: 'child', displayName: 'Kind', ...extra,
});

describe('parseSeed spelling fields', () => {
  it('maps spellingCategories to JSON and showClue to 0|1, with null and true as defaults', () => {
    const rows = parseSeed({
      accounts: [
        account({ spellingCategories: ['Klasse 1', 'Klasse 2'], showClue: false }),
        account({ username: 'zwei', spellingCategories: null }),
        account({ username: 'drei' }),
      ],
    });
    expect(rows[0]).toMatchObject({ spelling_categories: '["Klasse 1","Klasse 2"]', show_clue: 0 });
    expect(rows[1]).toMatchObject({ spelling_categories: null, show_clue: 1 });
    expect(rows[2]).toMatchObject({ spelling_categories: null, show_clue: 1 });
    expect(rows[0].spelling_focus_card_ids).toBeUndefined();
  });

  it('rejects invalid values with file: account N messages', () => {
    const bad = [
      [{ spellingCategories: '' }, /account 1: spellingCategories/],
      [{ spellingCategories: [''] }, /account 1: spellingCategories entries/],
      [{ spellingCategories: [' Klasse 1'] }, /account 1: spellingCategories entries/],
      [{ spellingCategories: ['Klasse 1', 'Klasse 1'] }, /account 1: spellingCategories has/],
      [{ spellingCategories: 'Klasse 1' }, /account 1: spellingCategories must be a list/],
      [{ spellingCategories: Array.from({ length: SPELLING_SCOPE_MAX + 1 }, (_, i) => `K${i}`) }, /account 1: spellingCategories may list at most/],
      [{ spellingCategories: ['x'.repeat(SPELLING_SCOPE_BYTES)] }, /account 1: spellingCategories must be at most/],
      [{ spellingCategories: ['a\uD800b'] }, /account 1: spellingCategories entries must be valid Unicode text/],
      [{ spellingCategories: ['a\uDC00b'] }, /account 1: spellingCategories entries must be valid Unicode text/],
      [{ showClue: 'yes' }, /account 1: showClue must be true or false/],
      [{ showClue: 1 }, /account 1: showClue must be true or false/],
    ];
    for (const [extra, expected] of bad) {
      expect(() => parseSeed({ accounts: [account(extra)] }, 'seed.local.json')).toThrow(expected);
    }
  });

  it('accepts exactly 16 KiB of spellingCategories JSON and rejects one byte more', () => {
    const exact = 'x'.repeat(SPELLING_SCOPE_BYTES - 4); // ["<exact>"] = SPELLING_SCOPE_BYTES bytes
    expect(Buffer.byteLength(JSON.stringify([exact]), 'utf8')).toBe(SPELLING_SCOPE_BYTES);
    expect(() => parseSeed({ accounts: [account({ spellingCategories: [exact] })] })).not.toThrow();
    expect(() => parseSeed({ accounts: [account({ spellingCategories: [exact + 'x'] })] })).toThrow(/must be at most/);
    expect(checkSeedAccount(manifest, account({ spellingCategories: [exact] }))).toBeNull();
    expect(checkSeedAccount(manifest, account({ spellingCategories: [exact + 'x'] }))).toMatch(/must be at most 16384/);
  });

  it('keeps an explicit empty spellingCategories list as an empty scope, not unrestricted', async () => {
    const rows = parseSeed({ accounts: [account({ spellingCategories: [] })] });
    expect(rows[0].spelling_categories).toBe('[]');
    expect(checkSeedAccount(manifest, account({ spellingCategories: [] }))).toBeNull();
    expect(await seedProblems(rows, manifest)).toEqual([]);
    const db = openMemoryDb();
    expect(seedUsers(db, rows)).toEqual(['kind']);
    const stored = db.prepare("SELECT * FROM users WHERE username = 'kind'").get();
    expect(stored.spelling_categories).toBe('[]');
    expect(spellingScopeOf(stored)).toEqual({ categories: [], focusCardIds: null });
  });
});

describe('seedUsers writes spelling fields', () => {
  it('creates the scope and show_clue on a current schema and never changes existing accounts', () => {
    const db = openMemoryDb();
    const first = parseSeed({ accounts: [account({ spellingCategories: ['Klasse 1'], showClue: false })] });
    expect(seedUsers(db, first)).toEqual(['kind']);
    const row = db.prepare("SELECT spelling_categories, spelling_focus_card_ids, show_clue FROM users WHERE username = 'kind'").get();
    expect(row).toEqual({ spelling_categories: '["Klasse 1"]', spelling_focus_card_ids: null, show_clue: 0 });

    const before = db.prepare("SELECT * FROM users WHERE username = 'kind'").get();
    const second = parseSeed({
      accounts: [
        account({ spellingCategories: ['Klasse 2'], showClue: true, displayName: 'Changed' }),
        account({ username: 'neu', spellingCategories: null }),
      ],
    });
    expect(second[0].show_clue).toBe(1);
    // seedUsers never touches an existing row, whatever its password or spelling fields say.
    db.prepare("UPDATE users SET password_hash = 'x' WHERE username = 'kind'").run();
    const beforeEdit = db.prepare("SELECT * FROM users WHERE username = 'kind'").get();
    expect(seedUsers(db, second)).toEqual(['neu']);
    expect(db.prepare("SELECT * FROM users WHERE username = 'kind'").get()).toEqual(beforeEdit);
    expect(beforeEdit.password_hash).toBe('x');
    expect(db.prepare("SELECT spelling_categories, show_clue FROM users WHERE username = 'neu'").get())
      .toEqual({ spelling_categories: null, show_clue: 1 });
    expect(before.show_clue).toBe(0);
  });

  it('works on a pre-030 schema (no spelling columns) and on a pre-032 schema (no show_clue)', () => {
    for (const upTo of [29, 31]) {
      const old = path.join(tmp, `migrations-up-to-${upTo}`);
      const pending = migrationFixture(MIGRATIONS, old, (f) => parseInt(f, 10) <= upTo);
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, old);
      const rows = parseSeed({ accounts: [account({ spellingCategories: ['Klasse 1'], showClue: false })] });
      expect(seedUsers(db, rows)).toEqual(['kind']);
      expect(runMigrations(db)).toEqual(pending);
      const stored = db.prepare("SELECT spelling_categories, show_clue FROM users WHERE username = 'kind'").get();
      if (upTo === 29) expect(stored).toEqual({ spelling_categories: null, show_clue: 1 }); // 033 turns show_clue on
      else expect(stored).toEqual({ spelling_categories: '["Klasse 1"]', show_clue: 1 });
    }
  });
});

describe('checkSeedAccount spelling fields', () => {
  it('validates form only (unknown labels stay) and both seed-file and parsed-row spellings', async () => {
    expect(checkSeedAccount(manifest, account({ spellingCategories: ['Klasse 1', 'Unbekannt'] }))).toBeNull();
    expect(checkSeedAccount(manifest, account({ spellingCategories: null, showClue: false }))).toBeNull();
    expect(checkSeedAccount(manifest, account({ showClue: 'yes' }))).toMatch(/showClue/);
    expect(checkSeedAccount(manifest, account({ spellingCategories: 'Klasse 1' }))).toMatch(/spellingCategories/);
    expect(checkSeedAccount(manifest, account({ spellingCategories: [''] }))).toMatch(/spellingCategories/);

    const rows = parseSeed({ accounts: [account({ spellingCategories: ['Klasse 1'] })] });
    expect(await seedProblems(rows, manifest)).toEqual([]);
    expect(checkSeedAccount(manifest, { ...rows[0], spelling_categories: '{"not":"a list"}' })).toMatch(/spelling_categories/);
    expect(checkSeedAccount(manifest, { ...rows[0], spelling_categories: '[]' })).toBeNull();
    expect(checkSeedAccount(manifest, { ...rows[0], show_clue: 0 })).toBeNull();
    expect(checkSeedAccount(manifest, { ...rows[0], show_clue: 1 })).toBeNull();
    expect(checkSeedAccount(manifest, { ...rows[0], show_clue: 2 })).toMatch(/show_clue/);
    expect(checkSeedAccount(manifest, account({ spellingCategories: ['a\uD800b'] }))).toMatch(/valid Unicode text/);
  });
});
