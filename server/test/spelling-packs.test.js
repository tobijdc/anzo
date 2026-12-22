// Spelling packages (B1 server): fixed catalog + optional local override, the third effective filter (own package
// choice), the learner packs API, the summary practice block, the admin reset/readback and the catalog failure path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadContent } from '../src/content/loader.js';
import { openMemoryDb } from '../src/db/index.js';
import { seedUsers, spellingPracticePackIdsOf } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import {
  catalogDigest, defaultCatalog, labelsOfKeys, PACK_KEYS, PackCatalogError, parseSpellingLevels, practiceCategoriesOf,
  readSpellingCatalog,
} from '../src/spelling/packs.js';
import { candidatesFor, scopedBankCounts, spellingCategoryStats } from '../src/spelling/runs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = path.resolve(here, '../../content');
const content = loadContent({ contentDir: CONTENT_DIR });
const STAMP = '2026-09-01T08:00:00.000Z';
const NOW = new Date('2026-09-03T08:00:00.000Z'); // Amsterdam: 2026-09-03

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-packs-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let appCounter = 0;
const nextLevelsFile = () => path.join(tmp, `levels-${(appCounter += 1)}.json`);

/** The app over an in-memory DB with these cards live; a stub audio manifest serves every clip pair. */
function makeApp(cards, { levelsFile = nextLevelsFile() } = {}) {
  const db = openMemoryDb();
  seedUsers(db);
  const config = {
    version: 'test', sessionSecret: 's'.repeat(48), dataDir: tmp, audioDir: tmp, modelsDir: tmp, contentDir: CONTENT_DIR,
    clientDist: path.join(tmp, 'no-dist'), loginRateLimit: 10, spellingLevelsFile: levelsFile,
  };
  const audio = {
    spellingBoth: () => ({ audio: '/audio/de/aaaaaaaaaaaaaaaa.mp3', audioSlow: '/audio/de/bbbbbbbbbbbbbbbb.mp3' }),
    both: () => ({ audio: '/audio/de/aaaaaaaaaaaaaaaa.mp3', audioSlow: '/audio/de/bbbbbbbbbbbbbbbb.mp3' }),
  };
  const app = createApp({ db, content, audio, config, logger: pino({ level: 'silent' }) });
  const words = new Map();
  for (const entry of cards) words.set(addCard(db, entry), entry.word);
  return { db, app, words, levelsFile };
}

function addCard(db, { word, locale = 'de-AT', exampleSentence = null, category = 'Klasse 1', archived = false }) {
  const cardId = spellingCardId({ locale, word });
  db.prepare(`INSERT INTO spelling_cards
              (card_id, locale, word, example_sentence, category, archived, created_at, archived_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(cardId, locale, word, exampleSentence, category, archived ? 1 : 0, STAMP, archived ? STAMP : null);
  return cardId;
}

function addProgress(db, userId, cardId, dueDay = '2026-09-01', strength = 1) {
  db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)`).run(userId, cardId, strength, dueDay, STAMP, STAMP);
}

const idOf = (db, username) => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);
const storedPractice = (db, id) => db.prepare('SELECT spelling_practice_pack_ids FROM users WHERE id = ?').pluck().get(id);
const setPractice = (db, id, value) => db.prepare('UPDATE users SET spelling_practice_pack_ids = ? WHERE id = ?')
  .run(value === null ? null : JSON.stringify(value), id);

async function login(app, username) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ username, password: username });
  expect(res.status).toBe(200);
  return agent;
}

async function adminAgent(app) {
  const agent = await login(app, 'admin');
  expect((await agent.post('/api/auth/password').send({ current: 'admin', next: 'beheer-test-1' })).status).toBe(204);
  return agent;
}

describe('spelling package catalog', () => {
  it('fixes six opaque keys, fixed title keys, disjoint default labels and order 1..6', () => {
    const catalog = defaultCatalog();
    expect(catalog.map((pack) => pack.key)).toEqual(PACK_KEYS);
    expect(PACK_KEYS).toHaveLength(6);
    expect(new Set(PACK_KEYS).size).toBe(6);
    for (const key of PACK_KEYS) expect(key).toMatch(/^[a-z0-9]{3,5}$/);
    expect(catalog.map((pack) => pack.order)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(catalog.map((pack) => pack.labels)).toEqual([['Klasse 1'], ['Klasse 2'], ['Klasse 3'], ['Klasse 4'], ['Klasse 5'], ['Klasse 6']]);
    for (const pack of catalog) expect(pack.titleKey).toBe(`spelling.pack.${pack.key}`);
    expect(parseSpellingLevels({})).toEqual(catalog);
    expect(catalogDigest(parseSpellingLevels({}))).toBe(catalogDigest(catalog));
    expect(labelsOfKeys(catalog, ['p7m', 'p2v'])).toEqual(['Klasse 1', 'Klasse 2']);
    expect(labelsOfKeys(catalog, ['does-not-exist'])).toEqual([]);
    expect(practiceCategoriesOf(catalog, ['does-not-exist'])).toBe('[]');
  });

  it('accepts a valid local override and rejects every defect instead of falling back', () => {
    const [a, b] = PACK_KEYS;
    const override = { [a]: { labels: ['Klasse 1', 'Klasse 1b'], order: 2 }, [b]: { labels: ['Klasse 2'], order: 1 } };
    const parsed = parseSpellingLevels(override);
    expect(parsed.map((pack) => pack.key)).toEqual([b, a, ...PACK_KEYS.slice(2)]);
    expect(parsed[1].labels).toEqual(['Klasse 1', 'Klasse 1b']);
    expect(catalogDigest(parsed)).not.toBe(catalogDigest(defaultCatalog()));

    const path = nextLevelsFile();
    expect(readSpellingCatalog(path)).toEqual(defaultCatalog()); // absent file = built-in catalog
    fs.writeFileSync(path, JSON.stringify(override));
    expect(readSpellingCatalog(path)).toEqual(parsed);

    const defects = [
      [], 'x', null,
      { nope: { labels: ['Klasse 9'] } },
      { [a]: { labels: ['Klasse 1'], titleKey: 'spelling.pack.x' } },
      { [a]: { labels: [] } },
      { [a]: { labels: ['Klasse 1', 'Klasse 1'] } },
      { [a]: { labels: ['Klasse 1'] }, [b]: { labels: ['Klasse 1'] } },
      { [a]: { labels: [' Klasse 1'] } },
      { [a]: { labels: [42] } },
      { [a]: { labels: 'Klasse 1' } },
      { [a]: { order: 1.5 } },
      { [a]: { order: 0 } },
      { [a]: { labels: ['Klasse 1'], order: 2 }, [b]: { labels: ['Klasse 2'], order: 2 } },
    ];
    for (const bad of defects) expect(() => parseSpellingLevels(bad), JSON.stringify(bad)).toThrow(PackCatalogError);
    for (const raw of ['{', '[]', '{"nope":{}}']) {
      const file = nextLevelsFile();
      fs.writeFileSync(file, raw);
      expect(() => readSpellingCatalog(file), raw).toThrow(PackCatalogError);
    }
  });
});

describe('effective spelling filter: live ∩ admin categories ∩ admin focus ∩ own packages', () => {
  it('applies an own selection alone and never treats an unknown or empty resolution as unrestricted', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    addCard(db, { word: 'Haus', category: 'Klasse 1' });
    addCard(db, { word: 'Berg', category: 'Klasse 2' });

    // No selection: NULL leaves the whole live bank.
    expect(scopedBankCounts(db, kid1)).toBe(null);
    expect(candidatesFor(db, kid1, NOW).fresh).toHaveLength(2);

    // Own selection only: the effective count uses the catalog labels, the admin-only count stays null.
    setPractice(db, kid1, ['p2v']);
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 1, categoryCount: null, focusCount: null });
    expect(candidatesFor(db, kid1, NOW).fresh.map((card) => card.cardId))
      .toEqual([spellingCardId({ locale: 'de-AT', word: 'Berg' })]);
    expect(scopedBankCounts(db, kid1, { includePractice: false })).toBe(null);
    expect(spellingCategoryStats(db, kid1)).toEqual(expect.arrayContaining([
      { category: 'Klasse 1', words: 1, practised: 0 }, { category: 'Klasse 2', words: 1, practised: 0 },
    ]));

    // An unknown key, an explicit empty list and a hand-edited non-string all resolve to '[]' (matches nothing).
    for (const stored of [['missing'], [], [{ x: 1 }]]) {
      setPractice(db, kid1, stored);
      expect(candidatesFor(db, kid1, NOW)).toEqual({ due: [], fresh: [] });
      expect(scopedBankCounts(db, kid1)).toEqual({ words: 0, categoryCount: null, focusCount: null });
    }
    db.prepare('UPDATE users SET spelling_practice_pack_ids = ? WHERE id = ?').run('[{}]', kid1);
    expect(spellingPracticePackIdsOf(db.prepare('SELECT * FROM users WHERE id = ?').get(kid1))).toEqual([]);
    expect(candidatesFor(db, kid1, NOW)).toEqual({ due: [], fresh: [] });
  });

  it('intersects all three filters: admin categories, admin focus and own packages', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    const haus = addCard(db, { word: 'Haus', category: 'Klasse 1' });
    const tisch = addCard(db, { word: 'Tisch', category: 'Klasse 1' });
    addCard(db, { word: 'Teller', category: 'Klasse 2' });
    const berg = addCard(db, { word: 'Berg', category: 'Klasse 2' });
    db.prepare('UPDATE users SET spelling_categories = ?, spelling_focus_card_ids = ?, spelling_practice_pack_ids = ? WHERE id = ?')
      .run(JSON.stringify(['Klasse 1', 'Klasse 2']), JSON.stringify([haus, berg]), JSON.stringify(['p2v']), kid1);

    expect(candidatesFor(db, kid1, NOW).fresh.map((card) => card.cardId)).toEqual([berg]);
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 1, categoryCount: 2, focusCount: 2 });
    expect(scopedBankCounts(db, kid1, { includePractice: false })).toEqual({ words: 2, categoryCount: 2, focusCount: 2 });
    expect(candidatesFor(db, kid1, NOW).fresh.map((card) => card.cardId)).not.toContain(haus);
    expect(candidatesFor(db, kid1, NOW).fresh.map((card) => card.cardId)).not.toContain(tisch);
  });

  it('summary.practice exists only with an own choice and explains an empty intersection as no_scope_words', async () => {
    const cards = [
      { word: 'Haus', category: 'Klasse 1' }, { word: 'Tisch', category: 'Klasse 1' },
      { word: 'Berg', category: 'Klasse 2' },
    ];
    const { db, app } = makeApp(cards);
    const admin = await adminAgent(app);
    const kid = await login(app, 'kid2');
    const kidId = idOf(db, 'kid2');

    // Without an own choice the summary shape is exactly the old one (no practice key), even with an admin scope.
    await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Klasse 1'] } });
    const before = (await kid.get('/api/spelling/summary')).body;
    expect(before).toEqual({
      bank: { published: true, words: 3 }, scope: { words: 2, categoryCount: 1, focusCount: null },
      due: 0, fresh: 2, openRun: null, canStart: true, reason: null,
    });
    expect(before).not.toHaveProperty('practice');

    // Select Klasse 2 while the admin still only releases Klasse 1: disjoint, never a fallback to the wider bank.
    setPractice(db, kidId, ['p2v']);
    const disjoint = (await kid.get('/api/spelling/summary')).body;
    expect(disjoint).toEqual({
      bank: { published: true, words: 3 }, scope: { words: 2, categoryCount: 1, focusCount: null },
      practice: { words: 0, practised: 0, canChoose: true, packCount: 1 },
      due: 0, fresh: 0, openRun: null, canStart: false, reason: 'no_scope_words',
    });
    const refused = await kid.post('/api/spelling/runs');
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: 'no_scope_words' });
    expect(storedPractice(db, kidId)).toBe('["p2v"]'); // no automatic reset or rewrite

    // A hand-edited empty list is also no_scope_words, never nothing_due, and remains stored as it is.
    db.prepare(`UPDATE users SET spelling_categories = NULL, spelling_practice_pack_ids = '[]' WHERE id = ?`).run(kidId);
    const empty = (await kid.get('/api/spelling/summary')).body;
    expect(empty).toMatchObject({
      practice: { words: 0, practised: 0, canChoose: true, packCount: 0 },
      due: 0, fresh: 0, canStart: false, reason: 'no_scope_words',
    });
    expect(empty).not.toHaveProperty('scope');
    expect((await kid.post('/api/spelling/runs')).body).toEqual({ error: 'no_scope_words' });
    expect(storedPractice(db, kidId)).toBe('[]');
  });

  it('leaves an open round, its pins and its prompt untouched when the own choice changes', async () => {
    const cards = [
      { word: 'Haus', category: 'Klasse 1' }, { word: 'Berg', category: 'Klasse 2' },
    ];
    const { db, app, words } = makeApp(cards);
    const kid = await login(app, 'kid1');
    const kidId = idOf(db, 'kid1');

    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const promptId = started.body.state.current.promptId;
    const order = JSON.parse(db.prepare('SELECT card_ids FROM spelling_runs WHERE id = ?').pluck().get(runId));
    const pins = db.prepare('SELECT pinned_cards FROM spelling_runs WHERE id = ?').pluck().get(runId);

    setPractice(db, kidId, ['p2v']); // a wholly different class while the round is open
    expect((await kid.get(`/api/spelling/runs/${runId}`)).body.current.promptId).toBe(promptId);
    const resumed = await kid.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.created).toBe(false);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current.promptId).toBe(promptId);
    expect(JSON.parse(db.prepare('SELECT card_ids FROM spelling_runs WHERE id = ?').pluck().get(runId))).toEqual(order);
    expect(db.prepare('SELECT pinned_cards FROM spelling_runs WHERE id = ?').pluck().get(runId)).toBe(pins);
    expect(JSON.stringify(resumed.body)).not.toContain('Klasse');
    expect(words.size).toBe(2);
  });
});

describe('packs API and version token', () => {
  it('GET /packs lists every released package incl. words 0, counts practised and leaks no bank data', async () => {
    const cards = [
      { word: 'Haus', category: 'Klasse 1' }, { word: 'Tisch', category: 'Klasse 1' },
      { word: 'Berg', category: 'Klasse 4' }, { word: 'Nomenwort', category: 'Nomen' },
    ];
    const { db, app } = makeApp(cards);
    const kid = await login(app, 'kid1');
    const kidId = idOf(db, 'kid1');
    const haus = spellingCardId({ locale: 'de-AT', word: 'Haus' });
    addProgress(db, kidId, haus, '2020-01-01', 4);
    db.prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by)
                VALUES ('spellingBankRevision', 'spelling-raw-secret-revision', 'x', 'test')`).run();

    const res = await kid.get('/api/spelling/packs');
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('all');
    expect(res.body.canChoose).toBe(true);
    expect(typeof res.body.version).toBe('string');
    expect(res.body.version).not.toContain('spelling-raw-secret-revision');
    expect(res.body.allowedWords).toBe(4); // the unassigned label counts in all-allowed mode
    expect(res.body.packs).toHaveLength(6);
    const byKey = Object.fromEntries(res.body.packs.map((pack) => [pack.key, pack]));
    expect(Object.keys(byKey).sort()).toEqual([...PACK_KEYS].sort());
    for (const pack of res.body.packs) {
      expect(Object.keys(pack).sort()).toEqual(['key', 'practised', 'selected', 'titleKey', 'words']);
      expect(pack.titleKey).toBe(`spelling.pack.${pack.key}`);
      expect(pack.selected).toBe(false);
    }
    expect(byKey.p7m).toMatchObject({ words: 2, practised: 1 });
    expect(byKey.r9x).toMatchObject({ words: 1, practised: 0 });
    expect(byKey.p2v).toMatchObject({ words: 0, practised: 0 });

    const json = JSON.stringify(res.body);
    for (const text of ['Haus', 'Tisch', 'Berg', 'Nomenwort', 'Klasse 1', 'Klasse 4', 'Nomen', haus, 'spelling-raw-secret-revision']) {
      expect(json).not.toContain(text);
    }

    // A focus narrows the numbers but not the set of released packages; progress alone never changes the version.
    db.prepare('UPDATE users SET spelling_focus_card_ids = ? WHERE id = ?').run(JSON.stringify([haus]), kidId);
    const focused = (await kid.get('/api/spelling/packs')).body;
    expect(focused.packs).toHaveLength(6);
    expect(focused.allowedWords).toBe(1);
    expect(focused.packs.find((pack) => pack.key === 'p7m')).toMatchObject({ words: 1, practised: 1 });
    expect(focused.packs.find((pack) => pack.key === 'r9x')).toMatchObject({ words: 0, practised: 0 });
    expect(focused.version).not.toBe(res.body.version);

    // Admin categories release only their packages and remove the unassigned label from allowedWords.
    await adminAgent(app); // login is enough to change the row directly; keep the admin flow covered elsewhere
    db.prepare('UPDATE users SET spelling_categories = ?, spelling_focus_card_ids = NULL WHERE id = ?')
      .run(JSON.stringify(['Klasse 1', 'Klasse 4']), kidId);
    const released = (await kid.get('/api/spelling/packs')).body;
    expect(released.packs.map((pack) => pack.key)).toEqual(['p7m', 'r9x']);
    expect(released.allowedWords).toBe(3);
  });

  it('PUT /selection validates shape, stale version, membership and writes only the own selection', async () => {
    const cards = [
      { word: 'Haus', category: 'Klasse 1' }, { word: 'Berg', category: 'Klasse 2' },
      { word: 'Fluss', category: 'Klasse 4' },
    ];
    const { db, app } = makeApp(cards);
    const kid = await login(app, 'kid2');
    const kidId = idOf(db, 'kid2');
    const admin = await adminAgent(app);
    const get = async () => (await kid.get('/api/spelling/packs')).body;

    const initial = await get();
    const emptyBody = await kid.put('/api/spelling/packs/selection');
    expect(emptyBody.status).toBe(400);
    expect(emptyBody.body).toEqual({ error: 'invalid_selection' });
    for (const body of [[], {}, { mode: 'nope', version: initial.version },
      { mode: 'all', keys: [], version: initial.version }, { mode: 'selected', version: initial.version },
      { mode: 'selected', keys: [], version: initial.version }, { mode: 'selected', keys: ['p7m', 'p7m'], version: initial.version },
      { mode: 'selected', keys: [42], version: initial.version }, { mode: 'all', version: initial.version, userId: kidId },
      { mode: 'selected', keys: ['p7m'], version: initial.version, extra: true }]) {
      const res = await kid.put('/api/spelling/packs/selection').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_selection' });
    }
    expect(storedPractice(db, kidId)).toBeNull();

    // Missing/wrong/stale version is 409, and the version wins over an unknown/focusless key.
    for (const version of [undefined, 42, '', 'stale-token']) {
      const res = await kid.put('/api/spelling/packs/selection').send({ mode: 'selected', keys: ['unknown-key'], version });
      expect(res.status, JSON.stringify(version)).toBe(409);
      expect(res.body).toEqual({ error: 'selection_stale' });
    }

    // Unknown, unreleased and focusless keys are all the same 400 and are never echoed.
    for (const key of ['unknown-key', 'Klasse 1']) {
      const res = await kid.put('/api/spelling/packs/selection').send({ mode: 'selected', keys: [key], version: initial.version });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_selection' });
      expect(JSON.stringify(res.body)).not.toContain(key);
    }
    await admin.patch(`/api/admin/users/${kidId}`).send({ spellingScope: { categories: ['Klasse 1', 'Klasse 2'], focusCardIds: [spellingCardId({ locale: 'de-AT', word: 'Haus' })] } });
    const focused = await get();
    for (const key of ['r9x', 'p2v']) {
      const res = await kid.put('/api/spelling/packs/selection').send({ mode: 'selected', keys: [key], version: focused.version });
      expect(res.status, `focusless/unreleased ${key}`).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_selection' });
    }

    // A valid selection replaces the list; mode all clears it back to SQL NULL; the answer is the fresh view.
    const selected = await kid.put('/api/spelling/packs/selection').send({ mode: 'selected', keys: ['p7m'], version: focused.version });
    expect(selected.status).toBe(200);
    expect(selected.body.mode).toBe('selected');
    expect(selected.body.packs.find((pack) => pack.key === 'p7m').selected).toBe(true);
    expect(selected.body.packs.find((pack) => pack.key === 'p2v').selected).toBe(false);
    expect(storedPractice(db, kidId)).toBe('["p7m"]');
    const afterSelected = await get();
    expect(afterSelected).toEqual(selected.body);

    const all = await kid.put('/api/spelling/packs/selection').send({ mode: 'all', version: selected.body.version });
    expect(all.status).toBe(200);
    expect(all.body.mode).toBe('all');
    expect(all.body.packs.every((pack) => pack.selected === false)).toBe(true);
    expect(storedPractice(db, kidId)).toBeNull();

    // Another device's stale version or an admin change is a conflict and writes nothing.
    db.prepare("UPDATE users SET spelling_practice_pack_ids = '[\"p2v\"]' WHERE id = ?").run(kidId);
    const conflictOld = await kid.put('/api/spelling/packs/selection').send({ mode: 'all', version: all.body.version });
    expect(conflictOld.status).toBe(409);
    expect(conflictOld.body).toEqual({ error: 'selection_stale' });
    expect(storedPractice(db, kidId)).toBe('["p2v"]');

    // Unknown body fields are refused before any write.
    const freshVersion = (await get()).version;
    const extra = await kid.put('/api/spelling/packs/selection').send({ mode: 'all', version: freshVersion, labels: [] });
    expect(extra.status).toBe(400);
    expect(extra.body).toEqual({ error: 'invalid_selection' });
    expect(storedPractice(db, kidId)).toBe('["p2v"]');
  });

  it('the version is account-bound, ignores progress and follows admin, bank and catalog changes', async () => {
    const cards = [{ word: 'Haus', category: 'Klasse 1' }];
    const levelsFile = nextLevelsFile();
    const { db, app, words } = makeApp(cards, { levelsFile });
    const kid1 = await login(app, 'kid1');
    const kid2 = await login(app, 'kid2');
    const kid1Id = idOf(db, 'kid1');
    const version = async (agent) => (await agent.get('/api/spelling/packs')).body.version;

    const v1 = await version(kid1);
    expect(await version(kid2)).not.toBe(v1); // same state, different account
    addProgress(db, kid1Id, [...words.keys()][0], '2020-01-01', 2);
    expect(await version(kid1)).toBe(v1); // progress alone changes no version
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES ('spellingBankRevision', 'spelling-v2', 'x', 'test')").run();
    const v2 = await version(kid1);
    expect(v2).not.toBe(v1);
    db.prepare("UPDATE users SET spelling_categories = '[\"Klasse 1\"]' WHERE id = ?").run(kid1Id);
    const v3 = await version(kid1);
    expect(v3).not.toBe(v2);
    db.prepare("UPDATE users SET spelling_practice_pack_ids = '[\"p7m\"]' WHERE id = ?").run(kid1Id);
    const v4 = await version(kid1);
    expect(v4).not.toBe(v3);
    fs.writeFileSync(levelsFile, JSON.stringify({ p7m: { labels: ['Klasse 1', 'Klasse 1plus'] } }));
    expect(await version(kid1)).not.toBe(v4);
  });

  it('practised counts a wrong first attempt once, an open round counts, and progress survives a selection switch', async () => {
    const cards = [
      { word: 'Haus', category: 'Klasse 1' }, { word: 'Tisch', category: 'Klasse 1' },
      { word: 'Berg', category: 'Klasse 2' },
    ];
    const { db, app } = makeApp(cards);
    const kid = await login(app, 'kid1');
    const kidId = idOf(db, 'kid1');
    const started = await kid.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const order = JSON.parse(db.prepare('SELECT card_ids FROM spelling_runs WHERE id = ?').pluck().get(runId));
    const words = new Map(cards.map((entry) => [spellingCardId({ locale: 'de-AT', word: entry.word }), entry.word]));
    const firstCard = order[0];
    const firstWord = words.get(firstCard);

    const firstCategory = cards.find((entry) => entry.word === firstWord).category;
    const firstKey = firstCategory === 'Klasse 1' ? 'p7m' : 'p2v';
    setPractice(db, kidId, [firstKey]);

    const attempt = await kid.post(`/api/spelling/runs/${runId}/attempt`)
      .send({ promptId: started.body.state.current.promptId, answer: 'falsch' });
    expect(attempt.status).toBe(200);
    expect(attempt.body.attempt.correct).toBe(false);
    expect(attempt.body.attempt.firstAttempt).toBe(true);

    const pack = (body, key) => body.packs.find((entry) => entry.key === key);
    const view1 = (await kid.get('/api/spelling/packs')).body;
    expect(pack(view1, firstKey)).toMatchObject({ words: firstCategory === 'Klasse 1' ? 2 : 1, practised: 1 });
    // The open run's answer is already in spelling_progress; a retry of the same card does not count twice.
    const summary1 = (await kid.get('/api/spelling/summary')).body;
    expect(summary1.practice).toEqual({ words: firstCategory === 'Klasse 1' ? 2 : 1, practised: 1, canChoose: true, packCount: 1 });
    expect(summary1.openRun).toEqual({ id: runId, startedAt: expect.any(String) });
    expect(summary1.canStart).toBe(true);

    // Switch the selection to the other class and back: the schedule/progress row stays, counts follow the filter.
    const otherKey = firstKey === 'p7m' ? 'p2v' : 'p7m';
    setPractice(db, kidId, [otherKey]);
    const viewOther = (await kid.get('/api/spelling/packs')).body;
    expect(pack(viewOther, firstKey).practised).toBe(1); // per-package numbers are before the own selection
    const summaryOther = (await kid.get('/api/spelling/summary')).body;
    expect(summaryOther.practice.packCount).toBe(1);
    expect(summaryOther.practice.words).toBe(1);
    expect(summaryOther.practice.practised).toBe(0);
    setPractice(db, kidId, [firstKey]);
    const summaryBack = (await kid.get('/api/spelling/summary')).body;
    expect(summaryBack.practice.practised).toBe(1);
    expect(db.prepare('SELECT COUNT(*) FROM spelling_progress WHERE user_id = ? AND card_id = ?').pluck().get(kidId, firstCard)).toBe(1);
  });

  it('requires authentication on both pack routes and keeps the existing write-origin guard', async () => {
    const { app } = makeApp([{ word: 'Haus', category: 'Klasse 1' }]);
    expect((await request(app).get('/api/spelling/packs')).status).toBe(401);
    const put = await request(app).put('/api/spelling/packs/selection').send({ mode: 'all', version: 'x' });
    expect(put.status).toBe(401);
    const kid = await login(app, 'kid1');
    const crossSite = await kid.put('/api/spelling/packs/selection').set('Origin', 'http://elsewhere.test')
      .send({ mode: 'all', version: 'x' });
    expect(crossSite.status).toBe(403);
    expect(crossSite.body).toEqual({ error: 'bad_origin' });
  });
});

describe('defective package catalog', () => {
  const defective = () => JSON.stringify({ p7m: { labels: ['Klasse 1', 'Klasse 1'] } });

  it('packs routes answer 503, summary reports an unavailable practice block and admin reset still works', async () => {
    const cards = [{ word: 'Haus', category: 'Klasse 1' }, { word: 'Tisch', category: 'Klasse 1' }];
    const levelsFile = nextLevelsFile();
    fs.writeFileSync(levelsFile, defective());
    const { db, app } = makeApp(cards, { levelsFile });
    const kid = await login(app, 'kid2');
    const kidId = idOf(db, 'kid2');
    const runner = await login(app, 'kid1');
    const runnerId = idOf(db, 'kid1');
    const admin = await adminAgent(app);

    expect((await kid.get('/api/spelling/packs')).status).toBe(503);
    expect((await kid.get('/api/spelling/packs')).body).toEqual({ error: 'packs_unavailable' });
    const putBad = await kid.put('/api/spelling/packs/selection').send({ mode: 'all', version: 'x' });
    expect(putBad.status).toBe(503);
    expect(putBad.body).toEqual({ error: 'packs_unavailable' });

    // Without an own choice the admin pool stays fully usable, including a new round.
    expect((await kid.get('/api/spelling/summary')).body).toEqual({
      bank: { published: true, words: 2 }, due: 0, fresh: 2, openRun: null, canStart: true, reason: null,
    });
    const started = await runner.post('/api/spelling/runs');
    expect(started.status).toBe(201);
    const runId = started.body.state.run.id;
    const promptId = started.body.state.current.promptId;

    // With an own choice and no open run: no invented counters, a readable unavailable state and 503 for new rounds.
    setPractice(db, kidId, ['p7m']);
    const unavailable = await kid.get('/api/spelling/summary');
    expect(unavailable.status).toBe(200);
    expect(unavailable.body).toEqual({
      bank: { published: true, words: 2 },
      practice: { words: null, practised: null, canChoose: true, packCount: 1, unavailable: true },
      due: 0, fresh: 0, openRun: null, canStart: false, reason: 'packs_unavailable',
    });
    const newRun = await kid.post('/api/spelling/runs');
    expect(newRun.status).toBe(503);
    expect(newRun.body).toEqual({ error: 'packs_unavailable' });

    // An open run still resumes by its pins, and its summary keeps canStart/reason semantics.
    setPractice(db, runnerId, ['p7m']);
    const resumed = await runner.post('/api/spelling/runs');
    expect(resumed.status).toBe(200);
    expect(resumed.body.state.run.id).toBe(runId);
    expect(resumed.body.state.current.promptId).toBe(promptId);
    const withOpen = (await runner.get('/api/spelling/summary')).body;
    expect(withOpen).toMatchObject({ openRun: { id: runId }, canStart: true, reason: null });
    expect(withOpen.practice).toEqual({ words: null, practised: null, canChoose: true, packCount: 1, unavailable: true });

    // Admin detail stays readable and an explicit reset works without a working catalog.
    const detail = await admin.get(`/api/admin/users/${kidId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.spellingPractice).toEqual({ mode: 'selected', packCount: 1, words: null });
    const reset = await admin.patch(`/api/admin/users/${kidId}`).send({ resetSpellingChoice: true });
    expect(reset.status).toBe(200);
    expect(storedPractice(db, kidId)).toBeNull();
    expect(reset.body.spellingPractice).toEqual({ mode: 'all', packCount: 0, words: 2 });

    // Fixing the file makes the pack routes work again without a restart.
    fs.writeFileSync(levelsFile, '{}');
    expect((await kid.get('/api/spelling/packs')).status).toBe(200);
  });
});
