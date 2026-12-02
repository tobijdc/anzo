import { describe, expect, it } from 'vitest';
import { roundQueue, selectRound } from '../src/spelling/queue.js';

const due = (cardId, dueDay) => ({ cardId, dueDay });
const fresh = (cardId) => ({ cardId });
const ids = (cards) => cards.map((card) => card.cardId);

describe('spelling round selection', () => {
  it('builds a due-only round oldest first, up to the hard maximum', () => {
    const reviews = Array.from({ length: 20 }, (_, i) => due(`r${String(i).padStart(2, '0')}`, `2026-09-${String(i + 1).padStart(2, '0')}`));
    const picked = selectRound({ due: reviews, fresh: [] });
    expect(picked.reviewCount).toBe(12);
    expect(picked.newCount).toBe(0);
    expect(ids(picked.cards)).toEqual(reviews.slice(0, 12).map((card) => card.cardId));
  });

  it('serves up to six new words when no reviews are due', () => {
    const picked = selectRound({ due: [], fresh: ['n7', 'n4', 'n2', 'n1', 'n3', 'n0', 'n6', 'n5'].map(fresh) });
    expect(picked.reviewCount).toBe(0);
    expect(picked.newCount).toBe(6);
    expect(ids(picked.cards)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n5']);
  });

  it('serves the whole fresh-only pool when it is below six', () => {
    const picked = selectRound({ due: [], fresh: ['n3', 'n1', 'n2', 'n0'].map(fresh) });
    expect(picked.newCount).toBe(4);
    expect(ids(picked.cards)).toEqual(['n0', 'n1', 'n2', 'n3']);
  });

  it('puts every due review before the new words in a mixed queue', () => {
    const reviews = [due('r6', '2026-09-06'), due('r1', '2026-09-01'), due('r3', '2026-09-03'),
      due('r2', '2026-09-02'), due('r5', '2026-09-05'), due('r4', '2026-09-04')];
    const picked = selectRound({ due: reviews, fresh: [fresh('n2'), fresh('n1')] });
    expect(ids(picked.cards)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'n1', 'n2']);
    expect(picked.reviewCount).toBe(6);
    expect(picked.newCount).toBe(2);
  });

  it('orders equal due days by card id', () => {
    const picked = selectRound({ due: [due('b', '2026-09-01'), due('a', '2026-09-01')], fresh: [] });
    expect(ids(picked.cards)).toEqual(['a', 'b']);
  });

  it('fills a 10-card round with seven reviews and three new words', () => {
    const reviews = Array.from({ length: 7 }, (_, i) => due(`r${i}`, '2026-09-01'));
    const picked = selectRound({ due: reviews, fresh: Array.from({ length: 3 }, (_, i) => fresh(`n${i}`)) });
    expect(picked.cards).toHaveLength(10);
    expect(picked.newCount).toBe(3);
  });

  it('limits new words by the one-third quota once six reviews are due', () => {
    const selection = (dueCount) => selectRound({
      due: Array.from({ length: dueCount }, (_, i) => due(`r${i}`, '2026-09-01')),
      fresh: Array.from({ length: 3 }, (_, i) => fresh(`n${i}`)),
    });
    expect(selection(6).newCount).toBe(3);
    expect(selection(6).cards).toHaveLength(9);
    expect(selection(8).newCount).toBe(2);
    expect(selection(9).newCount).toBe(1);
  });

  it.each([
    [1, 1, 0],
    [2, 3, 1],
    [3, 4, 1],
    [4, 6, 2],
  ])('%i due reviews yield %i cards and %i new words without padding', (dueCount, cardCount, newCount) => {
    const reviews = Array.from({ length: dueCount }, (_, i) => due(`r${i}`, '2026-09-01'));
    const picked = selectRound({ due: reviews, fresh: ['a', 'b', 'c', 'd', 'e', 'f'].map(fresh) });
    expect(picked.cards).toHaveLength(cardCount);
    expect(picked.newCount).toBe(newCount);
    expect(picked.reviewCount).toBe(dueCount);
    expect(picked.newCount * 3).toBeLessThanOrEqual(picked.cards.length);
  });

  it('keeps ten due reviews to ten cards with no new words', () => {
    const reviews = Array.from({ length: 10 }, (_, i) => due(`r${i}`, '2026-09-01'));
    const picked = selectRound({ due: reviews, fresh: ['a', 'b', 'c'].map(fresh) });
    expect(picked.cards).toHaveLength(10);
    expect(picked.newCount).toBe(0);
  });

  it('never lets new words exceed a third when reviews are due', () => {
    const selection = (dueCount) => selectRound({
      due: Array.from({ length: dueCount }, (_, i) => due(`r${i}`, '2026-09-01')),
      fresh: ['a', 'b', 'c', 'd', 'e'].map(fresh),
    });
    for (const dueCount of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const picked = selection(dueCount);
      expect(picked.newCount * 3, `due=${dueCount}`).toBeLessThanOrEqual(picked.cards.length);
    }
    expect(selection(6).newCount).toBe(3);
    expect(selection(6).cards).toHaveLength(9);
    expect(selection(7).newCount).toBe(3);
    expect(selection(7).cards).toHaveLength(10);
  });

  it('serves every available card when the mixed pool is smaller than six', () => {
    const reviews = [due('r1', '2026-09-01'), due('r2', '2026-09-02')];
    const freshCards = [fresh('n1')];
    const picked = selectRound({ due: reviews, fresh: freshCards });
    expect(ids(picked.cards)).toEqual(['r1', 'r2', 'n1']);
  });

  it('allows three new words when they are exactly a third of nine cards', () => {
    const reviews = Array.from({ length: 6 }, (_, i) => due(`r${i}`, '2026-09-01'));
    const picked = selectRound({ due: reviews, fresh: ['a', 'b', 'c', 'd'].map(fresh) });
    expect(picked.cards).toHaveLength(9);
    expect(picked.newCount).toBe(3);
    expect(picked.newCount * 3).toBe(picked.cards.length);
  });

  it('keeps the six-card floor and the ten-card target when the bank can supply them', () => {
    const six = selectRound({ due: Array.from({ length: 6 }, (_, i) => due(`r${i}`, '2026-09-01')), fresh: [] });
    expect(six.cards).toHaveLength(6);
    const ten = selectRound({ due: Array.from({ length: 7 }, (_, i) => due(`r${i}`, '2026-09-01')), fresh: [fresh('n1'), fresh('n2'), fresh('n3')] });
    expect(ten.cards).toHaveLength(10);
  });

  it('serves six fresh words without padding with future reviews', () => {
    const picked = selectRound({ due: [], fresh: Array.from({ length: 10 }, (_, i) => fresh(`n${i}`)) });
    expect(picked.cards).toHaveLength(6);
    expect(selectRound({ due: [], fresh: [] }).cards).toEqual([]);
  });
});

describe('spelling retry placement', () => {
  const base = Array.from({ length: 10 }, (_, i) => `c${i}`);
  const first = (cardId, correct) => ({ cardId, firstAttempt: true, correct });
  const retry = (cardId) => ({ cardId, firstAttempt: false, correct: true });

  it('puts a missed word back after at least five intervening cards', () => {
    const queue = roundQueue(base, [first('c0', false)]);
    expect(queue).toHaveLength(10);
    expect(queue.indexOf('c0')).toBe(5);
  });

  it('a correct first attempt just leaves the round', () => {
    expect(roundQueue(base, [first('c0', true)])).toEqual(base.slice(1));
  });

  it('a stored retry leaves the round and is not put back again', () => {
    const attempts = [first('c0', false), ...base.slice(1, 6).map((id) => first(id, true)), retry('c0')];
    expect(roundQueue(base, attempts)).toEqual(base.slice(6));
  });

  it('drops a retry that cannot keep the five-card gap, such as a miss on the final card', () => {
    const six = base.slice(0, 6);
    const attempts = [...base.slice(0, 5).map((id) => first(id, true)), first('c5', false)];
    expect(roundQueue(six, attempts)).toEqual([]);
  });
});
