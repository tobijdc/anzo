// Stable spelling card ids: id = sha1(locale + "\x00" + NFC(word)).slice(0, 16), lowercase hex, from node:crypto.
// Only the locale and the word identify a card: its position in the bank, category and example sentence do not, while a
// corrected spelling does. Progress therefore follows the word, not its metadata or its row. No I/O.

import { createHash } from 'node:crypto';

/** Stable id of a normalised spelling row ({ locale, word }). */
export function spellingCardId({ locale, word }) {
  return createHash('sha1').update(`${locale}\u0000${word.normalize('NFC')}`).digest('hex').slice(0, 16);
}
