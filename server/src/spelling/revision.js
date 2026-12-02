// The one spelling-bank revision: a digest of the live card rows, written to app_settings by the importer and read by
// runs and the audio store. The same rows always produce the same revision, independent of their order.
import { createHash } from 'node:crypto';

export const BANK_REVISION_KEY = 'spellingBankRevision';
const REVISION_PREFIX = 'spelling-';

/** The revision of a set of cards ({ card_id, locale, word, example_sentence, category }). */
export function bankRevision(cards) {
  const canonical = cards
    .map((c) => [c.card_id, c.locale, c.word, c.example_sentence ?? '', c.category].join('\u0000'))
    .sort()
    .join('\n');
  return `${REVISION_PREFIX}${createHash('sha1').update(canonical).digest('hex').slice(0, 16)}`;
}

/** The revision stored with the live bank, or null before the first import. */
export function readBankRevision(db) {
  return db.prepare('SELECT value FROM app_settings WHERE key = ?').pluck().get(BANK_REVISION_KEY) ?? null;
}
