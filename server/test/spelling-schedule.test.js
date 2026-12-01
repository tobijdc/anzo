import { describe, expect, it } from 'vitest';
import { amsterdamDate, dayDueInstant, dueDay, nextDate } from '../src/lib/gamification.js';

describe('dueDay (calendar-day review schedule)', () => {
  const now = new Date('2026-09-29T10:00:00Z');

  it('uses the [0,1,3,7,14,30] day ladder by strength', () => {
    expect([0, 1, 2, 3, 4, 5].map((strength) => dueDay(strength, now))).toEqual([
      '2026-09-29',
      '2026-09-30',
      '2026-10-02',
      '2026-10-06',
      '2026-10-13',
      '2026-10-29',
    ]);
  });

  it('a word missed at 23:50 Amsterdam time is due the next calendar day', () => {
    const summer = new Date('2026-07-15T21:50:00Z'); // 23:50 CEST
    expect(amsterdamDate(summer)).toBe('2026-07-15');
    expect(nextDate(amsterdamDate(summer))).toBe('2026-07-16');

    const winter = new Date('2026-01-15T22:50:00Z'); // 23:50 CET
    expect(amsterdamDate(winter)).toBe('2026-01-15');
    expect(nextDate(amsterdamDate(winter))).toBe('2026-01-16');
  });

  it('a late-evening review does not collapse onto the same due day', () => {
    const late = new Date('2026-07-15T21:50:00Z'); // 23:50 CEST
    expect(dueDay(1, late)).toBe('2026-07-16');
    expect(dueDay(1, late)).not.toBe(amsterdamDate(late));
  });

  it('keeps whole calendar days across the spring DST change', () => {
    const justAfterMidnight = new Date('2026-03-28T23:30:00Z'); // 00:30 CET on 29 March
    expect(amsterdamDate(justAfterMidnight)).toBe('2026-03-29');
    expect(dueDay(1, justAfterMidnight)).toBe('2026-03-30');
    expect(dueDay(2, justAfterMidnight)).toBe('2026-04-01');

    expect(dayDueInstant('2026-03-29')).toBe('2026-03-28T23:00:00.000Z'); // CET
    expect(dayDueInstant('2026-03-30')).toBe('2026-03-29T22:00:00.000Z'); // CEST
  });

  it('keeps whole calendar days across the autumn DST change', () => {
    const justAfterMidnight = new Date('2026-10-24T22:30:00Z'); // 00:30 CEST on 25 October
    expect(amsterdamDate(justAfterMidnight)).toBe('2026-10-25');
    expect(dueDay(1, justAfterMidnight)).toBe('2026-10-26');

    expect(dayDueInstant('2026-10-25')).toBe('2026-10-24T22:00:00.000Z'); // CEST
    expect(dayDueInstant('2026-10-26')).toBe('2026-10-25T23:00:00.000Z'); // CET
  });

  it('dayDueInstant is the first instant of the Amsterdam due day', () => {
    const instant = new Date(dayDueInstant('2026-10-26'));
    expect(amsterdamDate(instant)).toBe('2026-10-26');
    expect(amsterdamDate(new Date(instant.getTime() - 1))).toBe('2026-10-25');
  });
});
