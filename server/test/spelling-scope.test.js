// The per-account spelling scope (migration 030): the SQL predicate in server/src/spelling/runs.js that filters the
// round's candidate pools, and the summary count. NULL means no restriction, an empty array an explicit selection of
// nothing; a stored schedule is never touched by a scope change, so a word that returns to scope comes back due or
// still in the future, never as a new word.
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/index.js';
import { seedUsers } from '../src/lib/users.js';
import { spellingCardId } from '../src/spelling/cards.js';
import { candidatesFor, scopedBankCounts } from '../src/spelling/runs.js';
import { selectRound } from '../src/spelling/queue.js';

const NOW = new Date('2026-09-03T08:00:00.000Z'); // Amsterdam: 2026-09-03

const idOf = (db, username) => db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username);

function addCard(db, { word, category, locale = 'de-AT', archived = false }) {
  const cardId = spellingCardId({ locale, word });
  db.prepare(`INSERT INTO spelling_cards
              (card_id, locale, word, example_sentence, category, archived, created_at, archived_at)
              VALUES (?, ?, ?, NULL, ?, ?, '2026-09-01T08:00:00.000Z', ?)`)
    .run(cardId, locale, word, category, archived ? 1 : 0, archived ? '2026-09-02T08:00:00.000Z' : null);
  return cardId;
}

function addProgress(db, userId, cardId, dueDay, strength = 1) {
  db.prepare(`INSERT INTO spelling_progress (user_id, card_id, strength, due_day, created_at, updated_at)
              VALUES (?, ?, ?, ?, '2026-09-01T08:00:00.000Z', '2026-09-01T08:00:00.000Z')`).run(userId, cardId, strength, dueDay);
}

/** Store a scope on one account, as the admin write path does (NULL clears the dimension). */
function setScope(db, userId, { categories = null, focusCardIds = null } = {}) {
  db.prepare('UPDATE users SET spelling_categories = ?, spelling_focus_card_ids = ? WHERE id = ?')
    .run(categories === null ? null : JSON.stringify(categories), focusCardIds === null ? null : JSON.stringify(focusCardIds), userId);
}

const ids = (cards) => cards.map((card) => card.cardId);

describe('spelling scope', () => {
  it('NULL is unrestricted, an empty selection allows nothing and archived cards stay out of both', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    const kid2 = idOf(db, 'kid2');
    const kid3 = idOf(db, 'admin');
    const one = addCard(db, { word: 'Haus', category: 'Klasse 1' });
    addCard(db, { word: 'Berg', category: 'Klasse 4' });
    addCard(db, { word: 'Tal', category: 'Klasse 1', archived: true });

    // no stored selection: every live card, exactly as before the scope existed
    setScope(db, kid1);
    expect(ids(candidatesFor(db, kid1, NOW).fresh)).toEqual([one, spellingCardId({ locale: 'de-AT', word: 'Berg' })].sort());
    expect(scopedBankCounts(db, kid1)).toBe(null);

    // an explicit [] is a selection of nothing, on either dimension, and never a fallback to the whole bank
    setScope(db, kid2, { categories: [] });
    expect(candidatesFor(db, kid2, NOW)).toEqual({ due: [], fresh: [] });
    expect(scopedBankCounts(db, kid2)).toEqual({ words: 0, categoryCount: 0, focusCount: null });

    // both dimensions intersect: a card must pass each one that is set
    setScope(db, kid3, { categories: ['Klasse 1'], focusCardIds: [] });
    expect(candidatesFor(db, kid3, NOW)).toEqual({ due: [], fresh: [] });
    expect(scopedBankCounts(db, kid3)).toEqual({ words: 0, categoryCount: 1, focusCount: 0 });
  });

  it('a stored non-string element matches nothing and never widens to the whole bank', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    // A CSV label can itself look like JSON, and `json_each` renders a stored object element as exactly that text.
    const jsonLabel = addCard(db, { word: 'Haus', category: '{"name":"grade"}' });
    addCard(db, { word: 'Berg', category: 'Klasse 4' });

    // Migration 030's CHECK allows the outer array only, so `[{"name":"grade"}]` is legal SQL for a hand-edited row: the
    // object element must not confer membership, and the list must still allow nothing rather than everything.
    db.prepare('UPDATE users SET spelling_categories = ? WHERE id = ?').run('[{"name":"grade"}]', kid1);
    expect(candidatesFor(db, kid1, NOW)).toEqual({ due: [], fresh: [] });
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 0, categoryCount: 1, focusCount: null });

    // The same text as a genuine string element selects that label: the rule is the element's type, not its text.
    setScope(db, kid1, { categories: ['{"name":"grade"}'] });
    expect(ids(candidatesFor(db, kid1, NOW).fresh)).toEqual([jsonLabel]);
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 1, categoryCount: 1, focusCount: null });
  });

  it('two learners get different due and fresh pools', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');
    const kid2 = idOf(db, 'kid2');

    const dueOne = addCard(db, { word: 'Haus', category: 'Klasse 1' });
    const freshOne = addCard(db, { word: 'Tisch', category: 'Klasse 1' });
    const dueFour = addCard(db, { word: 'Berg', category: 'Klasse 4' });
    const freshFour = addCard(db, { word: 'Fluss', category: 'Klasse 4' });
    addCard(db, { word: 'Wolke', category: 'Klasse 1', archived: true });

    addProgress(db, kid1, dueOne, '2026-09-01');
    addProgress(db, kid2, dueFour, '2026-09-01');

    setScope(db, kid1, { categories: ['Klasse 1'] });
    setScope(db, kid2, { categories: ['Klasse 4'] });

    expect(candidatesFor(db, kid1, NOW)).toEqual({
      due: [{ cardId: dueOne, dueDay: '2026-09-01' }],
      fresh: [{ cardId: freshOne }],
    });
    expect(candidatesFor(db, kid2, NOW)).toEqual({
      due: [{ cardId: dueFour, dueDay: '2026-09-01' }],
      fresh: [{ cardId: freshFour }],
    });
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 2, categoryCount: 1, focusCount: null });
  });

  it('widening reuses due and future schedules instead of treating returning words as fresh', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');

    const dueWord = addCard(db, { word: 'Haus', category: 'Klasse 4' });
    const laterWord = addCard(db, { word: 'Berg', category: 'Klasse 4' });
    addProgress(db, kid1, dueWord, '2026-09-02', 3);
    addProgress(db, kid1, laterWord, '2026-09-20', 3);
    setScope(db, kid1, { categories: ['Klasse 1'] });

    // out of scope: neither pool holds a word the learner may not practise
    expect(candidatesFor(db, kid1, NOW)).toEqual({ due: [], fresh: [] });
    // the schedule is untouched by the selection
    expect(db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?').get(kid1, dueWord))
      .toEqual({ strength: 3, due_day: '2026-09-02' });

    setScope(db, kid1, { categories: ['Klasse 1', 'Klasse 4'] });
    const widened = candidatesFor(db, kid1, NOW);
    expect(widened.due).toEqual([{ cardId: dueWord, dueDay: '2026-09-02' }]);
    expect(widened.fresh).toEqual([]); // a seen word is never fresh, however long it was out of scope

    // a focus selection narrows the same pools further and does not re-date anything either
    setScope(db, kid1, { categories: ['Klasse 4'], focusCardIds: [laterWord] });
    expect(candidatesFor(db, kid1, NOW)).toEqual({ due: [], fresh: [] });
    expect(db.prepare('SELECT COUNT(*) FROM spelling_progress WHERE user_id = ?').pluck().get(kid1)).toBe(2);
  });

  it('one focused word makes one prompt when eligible', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');

    const haus = addCard(db, { word: 'Haus', category: 'Klasse 1' });
    addCard(db, { word: 'Tisch', category: 'Klasse 1' });
    addCard(db, { word: 'Berg', category: 'Klasse 4' });

    // A focus list narrows the levels to that one word: no padding, no second card of the same level.
    setScope(db, kid1, { categories: ['Klasse 1', 'Klasse 4'], focusCardIds: [haus] });
    const focused = candidatesFor(db, kid1, NOW);
    expect(ids(focused.fresh)).toEqual([haus]);
    expect(selectRound(focused).cards).toHaveLength(1);
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 1, categoryCount: 2, focusCount: 1 });

    // Once answered, the same word is a due review with one prompt, never a padded round.
    addProgress(db, kid1, haus, '2026-09-02');
    const reviewing = candidatesFor(db, kid1, NOW);
    expect(reviewing).toEqual({ due: [{ cardId: haus, dueDay: '2026-09-02' }], fresh: [] });
    expect(selectRound(reviewing).cards).toHaveLength(1);

    // Focused but outside the chosen levels: the intersection is empty, and never the wider bank.
    setScope(db, kid1, { categories: ['Klasse 4'], focusCardIds: [haus] });
    expect(candidatesFor(db, kid1, NOW)).toEqual({ due: [], fresh: [] });
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 0, categoryCount: 1, focusCount: 1 });

    // The same word focused twice in the levels that do hold it: still that one card.
    setScope(db, kid1, { categories: ['Klasse 1'], focusCardIds: [haus] });
    expect(selectRound(candidatesFor(db, kid1, NOW)).cards).toHaveLength(1);
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 1, categoryCount: 1, focusCount: 1 });
  });

  it('archived focus excludes the word until the stable ID returns', () => {
    const db = openMemoryDb();
    seedUsers(db);
    const kid1 = idOf(db, 'kid1');

    const haus = addCard(db, { word: 'Haus', category: 'Klasse 1' });
    addCard(db, { word: 'Tisch', category: 'Klasse 1' });
    addProgress(db, kid1, haus, '2026-09-02', 3);
    setScope(db, kid1, { focusCardIds: [haus] });
    expect(candidatesFor(db, kid1, NOW).due).toEqual([{ cardId: haus, dueDay: '2026-09-02' }]);

    // The stored id names the word, not its revision row: archiving it takes it out of practice, keeps the id selected and
    // keeps the schedule exactly as it was.
    db.prepare("UPDATE spelling_cards SET archived = 1, archived_at = '2026-09-02T08:00:00.000Z' WHERE card_id = ?").run(haus);
    expect(candidatesFor(db, kid1, NOW)).toEqual({ due: [], fresh: [] });
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 0, categoryCount: null, focusCount: 1 });
    expect(db.prepare('SELECT spelling_focus_card_ids FROM users WHERE id = ?').pluck().get(kid1)).toBe(JSON.stringify([haus]));
    expect(db.prepare('SELECT strength, due_day FROM spelling_progress WHERE user_id = ? AND card_id = ?').get(kid1, haus))
      .toEqual({ strength: 3, due_day: '2026-09-02' });

    // The same locale and word published again is the same id: it returns as the due review it was, never as a new word.
    db.prepare('UPDATE spelling_cards SET archived = 0, archived_at = NULL WHERE card_id = ?').run(haus);
    const back = candidatesFor(db, kid1, NOW);
    expect(back).toEqual({ due: [{ cardId: haus, dueDay: '2026-09-02' }], fresh: [] });
    expect(scopedBankCounts(db, kid1)).toEqual({ words: 1, categoryCount: null, focusCount: 1 });
    expect(selectRound(back).cards).toHaveLength(1);
  });
});
