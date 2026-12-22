// Migrations 023, 025, 026, 027, 029, 030, 031, 033 and 034: the spelling mode's own tables, card revisions, per-user
// progress, runs, idempotent first attempts, scoring, the answer-day goal snapshot, prompt secrets, the per-account scope
// and practice columns, the nullable clue a card may show and the hint default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openMemoryDb, runMigrations } from '../src/db/index.js';
import { deleteUser, seedUsers, USER_TABLES } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import { migrationFixture } from './migration-files.js';

const TABLES = ['spelling_attempts', 'spelling_cards', 'spelling_progress', 'spelling_runs'];
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const idOf = (db, username) => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);
const count = (db, table, where = '1 = 1', ...args) => db.prepare(`SELECT COUNT(*) FROM ${table} WHERE ${where}`).pluck().get(...args);

function insertCard(db, { locale = 'en', word = 'cat', exampleSentence = 'The cat sleeps.', category = 'animal', archived = false } = {}) {
  const cardId = spellingCardId({ locale, word });
  const row = db.prepare(`INSERT INTO spelling_cards (card_id, locale, word, example_sentence, category, archived, created_at, archived_at)
    VALUES (?, ?, ?, ?, ?, ?, '2026-09-01T08:00:00.000Z', ?)`)
    .run(cardId, locale, word, exampleSentence, category, archived ? 1 : 0, archived ? '2026-09-02T08:00:00.000Z' : null);
  return { cardId, rowId: row.lastInsertRowid };
}

function insertProgress(db, userId, cardId, { strength = 0, dueDay = '2026-09-01' } = {}) {
  return db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
    VALUES (?, ?, ?, ?, '2026-09-01T08:00:00.000Z', '2026-09-01T08:00:00.000Z')`).run(userId, cardId, strength, dueDay);
}

function insertRun(db, userId, { bankRevision = 'bank-2026-09-01', promptSecret = 'a'.repeat(64), startedAt = '2026-09-01T08:00:00.000Z', finishedAt = null, outcome = null } = {}) {
  if (promptSecret === null) {
    return db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, started_at, finished_at, outcome)
      VALUES (?, ?, ?, ?, ?)`).run(userId, bankRevision, startedAt, finishedAt, outcome).lastInsertRowid;
  }
  return db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, started_at, finished_at, outcome, prompt_secret)
    VALUES (?, ?, ?, ?, ?, ?)`).run(userId, bankRevision, startedAt, finishedAt, outcome, promptSecret).lastInsertRowid;
}

function insertAttempt(db, runId, userId, cardId, { first = false, submittedText = 'cat', correct = true, submittedAt = '2026-09-01T08:00:00.000Z' } = {}) {
  return db.prepare(`INSERT INTO spelling_attempts (run_id, user_id, card_id, first_attempt, submitted_text, correct, submitted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(runId, userId, cardId, first ? 1 : 0, submittedText, correct ? 1 : 0, submittedAt);
}

const indexList = (db, table) => Object.fromEntries(db.prepare('SELECT name, "unique" AS uniq, origin, partial FROM pragma_index_list(?)').all(table).map((i) => [i.name, i]));
const indexColumns = (db, index) => db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').pluck().all(index);
const columnNames = (db, table) => db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').pluck().all(table);

describe('migration 023: spelling tables', () => {
  it('applies from empty with its tables, columns, indexes and constraints', () => {
    const db = openMemoryDb();
    expect(runMigrations(db)).toEqual([]); // openMemoryDb already applied every migration, including 023
    expect(db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name IN (?, ?, ?, ?) ORDER BY name').pluck().all('table', ...TABLES))
      .toEqual(TABLES);

    expect(columnNames(db, 'spelling_cards')).toEqual([
      'id', 'card_id', 'locale', 'word', 'example_sentence', 'category', 'archived', 'created_at', 'archived_at', 'clue',
    ]);
    expect(columnNames(db, 'spelling_progress')).toEqual([
      'user_id', 'card_id', 'strength', 'due_day', 'created_at', 'updated_at',
    ]);
    expect(columnNames(db, 'spelling_runs')).toEqual([
      'id', 'user_id', 'bank_revision', 'card_ids', 'started_at', 'finished_at', 'outcome', 'pinned_cards', 'prompt_secret',
    ]);
    expect(columnNames(db, 'spelling_attempts')).toEqual([
      'id', 'run_id', 'user_id', 'card_id', 'first_attempt', 'submitted_text', 'correct', 'submitted_at',
      'schedule_strength', 'schedule_due_day', 'eligible', 'awarded_day', 'award_rank', 'goal_at_answer',
    ]);

    expect(indexList(db, 'spelling_cards')).toMatchObject({
      spelling_cards_live_card: { uniq: 1, partial: 1 },
      spelling_cards_card: { uniq: 0, partial: 0 },
      spelling_cards_locale_word: { uniq: 0, partial: 0 },
    });
    expect(indexColumns(db, 'spelling_cards_live_card')).toEqual(['card_id']);

    expect(db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').pluck().all('spelling_progress'))
      .toEqual(['user_id', 'card_id']);
    expect(indexList(db, 'spelling_progress')).toMatchObject({ spelling_progress_due: { uniq: 0, partial: 0 } });

    expect(indexList(db, 'spelling_runs')).toMatchObject({
      spelling_runs_user_open: { uniq: 0, partial: 1 },
      spelling_runs_user: { uniq: 0, partial: 0 },
    });
    expect(Object.values(indexList(db, 'spelling_runs')).some((i) => i.uniq === 1 && i.origin === 'u')).toBe(true);

    expect(indexList(db, 'spelling_attempts')).toMatchObject({
      spelling_attempts_first: { uniq: 1, partial: 1 },
      spelling_attempts_run: { uniq: 0, partial: 0 },
      spelling_attempts_card: { uniq: 0, partial: 0 },
      spelling_attempts_award_day_rank: { uniq: 1, partial: 1 },
    });
    expect(indexColumns(db, 'spelling_attempts_first')).toEqual(['run_id', 'card_id']);
    expect(columnNames(db, 'daily_goal_days')).toContain('spelling_only');
  });

  it('enforces one live card id, one progress row per user and card, and one first attempt per run and card', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    const { cardId } = insertCard(db);

    // A second live revision with the same id is refused; an archived one is history and stays allowed.
    expect(() => insertCard(db)).toThrow(/UNIQUE/);
    db.prepare("UPDATE spelling_cards SET archived = 1, archived_at = '2026-09-02T08:00:00.000Z' WHERE card_id = ?").run(cardId);
    const revision = insertCard(db);
    expect(revision.cardId).toBe(cardId);
    expect(count(db, 'spelling_cards', 'card_id = ?', cardId)).toBe(2);

    insertProgress(db, kid1, cardId);
    expect(() => insertProgress(db, kid1, cardId, { strength: 2 })).toThrow(/UNIQUE|PRIMARY/);

    const runId = insertRun(db, kid1);
    insertAttempt(db, runId, kid1, cardId, { first: true });
    expect(() => insertAttempt(db, runId, kid1, cardId, { first: true, submittedText: 'kat' })).toThrow(/UNIQUE/);
    // A retry in the same run is stored, and the same card may be the first attempt of another run.
    insertAttempt(db, runId, kid1, cardId, { submittedText: 'kat' });
    insertAttempt(db, insertRun(db, kid1, { startedAt: '2026-09-02T08:00:00.000Z' }), kid1, cardId, { first: true });
    expect(count(db, 'spelling_attempts', 'run_id = ?', runId)).toBe(2);
  });

  it('keeps progress per user and per card: deleting one row leaves every other user untouched', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    const kid2 = idOf(db, 'kid2');
    const { cardId } = insertCard(db);
    insertProgress(db, kid1, cardId);
    insertProgress(db, kid2, cardId);
    db.prepare('DELETE FROM spelling_progress WHERE user_id = ? AND card_id = ?').run(kid1, cardId);
    expect(count(db, 'spelling_progress', 'user_id = ? AND card_id = ?', kid1, cardId)).toBe(0);
    expect(count(db, 'spelling_progress', 'user_id = ? AND card_id = ?', kid2, cardId)).toBe(1);
  });

  it('finds a user\'s open run and records how a finished run ended', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    const open = insertRun(db, kid1);
    insertRun(db, kid1, { startedAt: '2026-09-02T08:00:00.000Z', finishedAt: '2026-09-02T08:05:00.000Z', outcome: 'completed' });
    insertRun(db, kid1, { startedAt: '2026-09-03T08:00:00.000Z', finishedAt: '2026-09-03T08:01:00.000Z', outcome: 'ended_early' });
    expect(db.prepare('SELECT id FROM spelling_runs WHERE user_id = ? AND finished_at IS NULL').pluck().all(kid1)).toEqual([open]);
    expect(db.prepare('SELECT outcome FROM spelling_runs WHERE finished_at IS NOT NULL ORDER BY id').pluck().all())
      .toEqual(['completed', 'ended_early']);
    // finished_at and outcome belong together, and a run must be pinned to a revision or a card set.
    expect(() => insertRun(db, kid1, { finishedAt: '2026-09-04T08:00:00.000Z' })).toThrow(/CHECK/);
    expect(() => insertRun(db, kid1, { bankRevision: null })).toThrow(/CHECK/);
  });

  it('account deletion removes every user-owned spelling row and keeps the shared card bank', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    const kid2 = idOf(db, 'kid2');
    const { cardId } = insertCard(db);
    insertProgress(db, kid1, cardId);
    insertProgress(db, kid2, cardId);
    const runId = insertRun(db, kid1);
    insertAttempt(db, runId, kid1, cardId, { first: true });

    expect(USER_TABLES.map(([table]) => table)).toEqual(expect.arrayContaining(['spelling_progress', 'spelling_runs', 'spelling_attempts']));
    expect(USER_TABLES.some(([table]) => table === 'spelling_cards')).toBe(false); // the bank is shared, not user-owned

    deleteUser(db, kid1);
    for (const table of ['spelling_progress', 'spelling_runs', 'spelling_attempts']) {
      expect(count(db, table, 'user_id = ?', kid1), table).toBe(0);
    }
    expect(count(db, 'spelling_runs')).toBe(0);
    expect(count(db, 'spelling_attempts')).toBe(0);
    expect(count(db, 'spelling_cards')).toBe(1);
    expect(count(db, 'spelling_progress', 'user_id = ?', kid2)).toBe(1);
    expect(count(db, 'spelling_progress', 'user_id NOT IN (SELECT id FROM users)')).toBe(0);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('migration 026 leaves existing attempts and goal days without a retroactive award', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-mig-026-')), 'up-to-025');
    try {
      const pending = migrationFixture(MIGRATIONS, dir, (f) => parseInt(f, 10) <= 25);
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, dir);
      seedUsers(db);
      const kid1 = idOf(db, 'kid1');
      const { cardId } = insertCard(db);
      insertProgress(db, kid1, cardId);
      const runId = insertRun(db, kid1, { promptSecret: null });
      insertAttempt(db, runId, kid1, cardId, { first: true });
      db.prepare("INSERT INTO daily_goal_days (user_id, day, goal, xp, reached_at) VALUES (?, '2026-09-01', 20, 30, 'x')").run(kid1);

      expect(runMigrations(db)).toEqual(pending);
      expect(db.prepare('SELECT eligible, awarded_day, award_rank, goal_at_answer FROM spelling_attempts').get())
        .toEqual({ eligible: 0, awarded_day: null, award_rank: null, goal_at_answer: null });
      expect(db.prepare('SELECT spelling_only FROM daily_goal_days').pluck().get()).toBe(0);
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('migration 029 backfills a private prompt secret for every existing run', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-mig-029-')), 'up-to-028');
    try {
      const pending = migrationFixture(MIGRATIONS, dir, (f) => parseInt(f, 10) <= 28);
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, dir);
      seedUsers(db);
      const kid1 = idOf(db, 'kid1');
      const kid2 = idOf(db, 'kid2');
      db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, started_at)
                  VALUES (?, ?, ?)`).run(kid1, 'bank-2026-09-01', '2026-09-01T08:00:00.000Z');
      db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, started_at)
                  VALUES (?, ?, ?)`).run(kid2, 'bank-2026-09-02', '2026-09-02T08:00:00.000Z');

      expect(runMigrations(db)).toEqual(pending);
      const rows = db.prepare('SELECT id, user_id, bank_revision, prompt_secret FROM spelling_runs ORDER BY id').all();
      expect(rows).toHaveLength(2);
      expect(rows.map(({ prompt_secret }) => prompt_secret)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/),
      ]));
      expect(new Set(rows.map(({ prompt_secret }) => prompt_secret)).size).toBe(2);
      expect(rows.map(({ user_id, bank_revision }) => ({ user_id, bank_revision }))).toEqual([
        { user_id: kid1, bank_revision: 'bank-2026-09-01' },
        { user_id: kid2, bank_revision: 'bank-2026-09-02' },
      ]);
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('030 leaves existing users unrestricted and preserves progress and open pins', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-mig-030-')), 'up-to-029');
    try {
      const pending = migrationFixture(MIGRATIONS, dir, (f) => parseInt(f, 10) <= 29);
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, dir);
      seedUsers(db);
      const kid1 = idOf(db, 'kid1');
      const { cardId } = insertCard(db);
      insertProgress(db, kid1, cardId, { strength: 2, dueDay: '2026-09-05' });
      const pinned = { [cardId]: { cardId, locale: 'en', word: 'cat', exampleSentence: 'The cat sleeps.', category: 'animal' } };
      const secret = 'a'.repeat(64);
      db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, pinned_cards, started_at, prompt_secret)
                  VALUES (?, 'bank-2026-09-01', ?, ?, '2026-09-01T08:00:00.000Z', ?)`)
        .run(kid1, JSON.stringify([cardId]), JSON.stringify(pinned), secret);

      // The roster of pending files is derived from the directory, so only a genuinely partial schema is spelled out.
      expect(runMigrations(db)).toEqual(pending);
      expect(runMigrations(db)).toEqual([]);

      // Every existing account, and one created afterwards, starts unrestricted: NULL means no restriction at all.
      expect(db.prepare('SELECT COUNT(*) FROM users WHERE spelling_categories IS NOT NULL OR spelling_focus_card_ids IS NOT NULL')
        .pluck().get()).toBe(0);
      db.prepare("INSERT INTO users (username, password_hash, role, display_name) VALUES ('later', 'h', 'child', 'Later')").run();
      expect(db.prepare("SELECT spelling_categories, spelling_focus_card_ids FROM users WHERE username = 'later'").get())
        .toEqual({ spelling_categories: null, spelling_focus_card_ids: null });

      // The columns hold a JSON array or nothing: an explicit empty selection is allowed, anything else is refused.
      const setCategories = db.prepare('UPDATE users SET spelling_categories = ? WHERE id = ?');
      expect(setCategories.run('[]', kid1).changes).toBe(1);
      expect(() => setCategories.run('{}', kid1)).toThrow(/CHECK/);
      expect(() => setCategories.run('animal', kid1)).toThrow(/CHECK/);
      expect(setCategories.run(null, kid1).changes).toBe(1);

      // The scope columns change nothing that was already there: the schedule and the open round's pins stay as stored.
      expect(db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?').get(kid1, cardId))
        .toEqual({ strength: 2, due_day: '2026-09-05' });
      expect(db.prepare('SELECT card_ids, pinned_cards, bank_revision, prompt_secret FROM spelling_runs').get())
        .toEqual({ card_ids: JSON.stringify([cardId]), pinned_cards: JSON.stringify(pinned), bank_revision: 'bank-2026-09-01', prompt_secret: secret });
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('031 adds a nullable clue and leaves live rows, archived rows, pins and progress exactly as they were', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-mig-031-')), 'up-to-030');
    try {
      const pending = migrationFixture(MIGRATIONS, dir, (f) => parseInt(f, 10) <= 30);
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, dir);
      seedUsers(db);
      const kid1 = idOf(db, 'kid1');
      expect(db.prepare("SELECT name FROM pragma_table_info('spelling_cards')").pluck().all()).not.toContain('clue');

      // An old bank with a live and an archived revision of one word, progress and an open round with pins.
      const live = insertCard(db, { word: 'Haus', exampleSentence: 'Das Haus ist alt.', category: 'Nomen' });
      const archivedId = spellingCardId({ locale: 'en', word: 'Hausx' });
      db.prepare(`INSERT INTO spelling_cards (card_id, locale, word, example_sentence, category, archived, created_at, archived_at)
        VALUES (?, 'en', 'Hausx', '', 'Nomen', 1, '2026-09-01T08:00:00.000Z', '2026-09-02T08:00:00.000Z')`).run(archivedId);
      insertProgress(db, kid1, live.cardId, { strength: 4, dueDay: '2026-09-09' });
      const pinned = { [live.cardId]: { cardId: live.cardId, locale: 'en', word: 'Haus', exampleSentence: 'Das Haus ist alt.', category: 'Nomen' } };
      db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, pinned_cards, started_at, prompt_secret)
                  VALUES (?, 'bank-2026-09-01', ?, ?, '2026-09-01T08:00:00.000Z', ?)`)
        .run(kid1, JSON.stringify([live.cardId]), JSON.stringify(pinned), 'a'.repeat(64));
      const before = db.prepare('SELECT * FROM spelling_cards ORDER BY id').all();

      expect(runMigrations(db)).toEqual(pending);
      expect(runMigrations(db)).toEqual([]); // a second run changes nothing

      // Every existing row is unchanged and carries no clue: an import is what gives a card a text, never a migration.
      expect(db.prepare('SELECT * FROM spelling_cards ORDER BY id').all()).toEqual(before.map((row) => ({ ...row, clue: null })));
      expect(db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?').get(kid1, live.cardId))
        .toEqual({ strength: 4, due_day: '2026-09-09' });
      expect(db.prepare('SELECT pinned_cards FROM spelling_runs').pluck().get()).toBe(JSON.stringify(pinned));

      // The column holds the displayed form or nothing: 8 to 160 characters of text, never a NUL, never a number.
      const setClue = db.prepare('UPDATE spelling_cards SET clue = ? WHERE card_id = ? AND archived = 0');
      expect(setClue.run('So schmeckt eine Chili.', live.cardId).changes).toBe(1);
      expect(setClue.run('1234 5678', live.cardId).changes).toBe(1); // text of the right length: the validator decides more
      expect(() => setClue.run('zu kurz', live.cardId)).toThrow(/CHECK/);
      expect(() => setClue.run('x'.repeat(161), live.cardId)).toThrow(/CHECK/);
      expect(() => setClue.run('a\u0000b'.padEnd(8, 'c'), live.cardId)).toThrow(/CHECK/);
      expect(setClue.run(null, live.cardId).changes).toBe(1);
      expect(db.prepare('SELECT clue FROM spelling_cards WHERE archived = 1').pluck().get()).toBeNull();
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });
  it('034 adds the own practice selection, keeping show_clue, admin lists, progress and pins', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-mig-034-')), 'up-to-033');
    try {
      const pending = migrationFixture(MIGRATIONS, dir, (f) => parseInt(f, 10) <= 33);
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, dir);
      seedUsers(db);
      const kid1 = idOf(db, 'kid1');
      const { cardId } = insertCard(db, { word: 'Haus', category: 'Klasse 1' });
      insertProgress(db, kid1, cardId, { strength: 3, dueDay: '2026-09-09' });
      const pinned = { [cardId]: { cardId, locale: 'en', word: 'Haus', exampleSentence: 'The cat sleeps.', category: 'Klasse 1', clue: null } };
      db.prepare(`INSERT INTO spelling_runs (user_id, bank_revision, card_ids, pinned_cards, started_at, prompt_secret)
                  VALUES (?, 'bank-2026-09-01', ?, ?, '2026-09-01T08:00:00.000Z', ?)`)
        .run(kid1, JSON.stringify([cardId]), JSON.stringify(pinned), 'a'.repeat(64));
      db.prepare('UPDATE users SET spelling_categories = ?, spelling_focus_card_ids = ?, show_clue = ? WHERE id = ?')
        .run(JSON.stringify(['Klasse 1']), JSON.stringify([cardId]), 0, kid1);

      expect(runMigrations(db)).toEqual(pending);
      expect(runMigrations(db)).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) FROM users WHERE spelling_practice_pack_ids IS NOT NULL').pluck().get()).toBe(0);
      expect(db.prepare('SELECT spelling_categories, spelling_focus_card_ids, show_clue, spelling_practice_pack_ids FROM users WHERE id = ?').get(kid1))
        .toEqual({ spelling_categories: '["Klasse 1"]', spelling_focus_card_ids: JSON.stringify([cardId]), show_clue: 0, spelling_practice_pack_ids: null });
      expect(db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?').get(kid1, cardId))
        .toEqual({ strength: 3, due_day: '2026-09-09' });
      expect(db.prepare('SELECT card_ids, pinned_cards FROM spelling_runs').get())
        .toEqual({ card_ids: JSON.stringify([cardId]), pinned_cards: JSON.stringify(pinned) });

      // NULL, [] and even a hand-edited array with non-strings are legal SQL; anything not a JSON array is refused.
      const set = db.prepare('UPDATE users SET spelling_practice_pack_ids = ? WHERE id = ?');
      expect(set.run('[]', kid1).changes).toBe(1);
      expect(set.run('[{}]', kid1).changes).toBe(1);
      expect(set.run('["p7m"]', kid1).changes).toBe(1);
      expect(() => set.run('{}', kid1)).toThrow(/CHECK/);
      expect(() => set.run('null', kid1)).toThrow(/CHECK/);
      expect(() => set.run('p7m', kid1)).toThrow(/CHECK/);
      expect(set.run(null, kid1).changes).toBe(1);
      db.prepare("INSERT INTO users (username, password_hash, role, display_name) VALUES ('later034', 'h', 'child', 'Later')").run();
      expect(db.prepare("SELECT spelling_practice_pack_ids FROM users WHERE username = 'later034'").pluck().get()).toBeNull();
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('033 turns show_clue on for every existing account and keeps the 0|1 CHECK', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-mig-033-')), 'up-to-032');
    try {
      const pending = migrationFixture(MIGRATIONS, dir, (f) => parseInt(f, 10) <= 32);
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, dir);
      seedUsers(db);
      // A 032-era database: a row inserted without the column defaults to 0, and an explicit opt-out is stored as 0.
      db.prepare("INSERT INTO users (username, password_hash, role, display_name) VALUES ('legacy', 'h', 'child', 'Legacy')").run();
      db.prepare('UPDATE users SET show_clue = 0').run();
      expect(db.prepare('SELECT show_clue FROM users ORDER BY id').pluck().all()).toEqual([0, 0, 0, 0]);

      expect(runMigrations(db)).toEqual(pending);
      expect(runMigrations(db)).toEqual([]); // a second run changes nothing

      expect(db.prepare('SELECT show_clue FROM users ORDER BY id').pluck().all()).toEqual([1, 1, 1, 1]);
      // Still per account switchable, and the CHECK from 032 remains: only 0 or 1 can be stored.
      const set = db.prepare("UPDATE users SET show_clue = ? WHERE username = 'kid1'");
      expect(set.run(0).changes).toBe(1);
      expect(set.run(1).changes).toBe(1);
      expect(() => set.run(2)).toThrow(/CHECK/);
      // A new account after the migration gets 1 from the code default, not the old column default.
      expect(seedUsers(db, [{ username: 'fresh', password: 'x', display_name: 'Fresh', role: 'child' }]))
        .toEqual(['fresh']);
      expect(db.prepare("SELECT show_clue FROM users WHERE username = 'fresh'").pluck().get()).toBe(1);
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });
});
