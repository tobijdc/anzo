// The one spelling-bank revision: a digest of the live card rows together with the clips those rows actually need.
// Written to app_settings by the importer and read by runs and the audio store. The same rows and the same voice/override
// settings always produce the same revision, independent of order and of CSV row order; a voice, lexicon or example change
// that moves a clip's file name produces a new revision, so a pinned old round keeps its old immutable store.
//
// The clue (spelling_cards.clue) is deliberately not in this digest: it is text a round shows, never something the voice
// says. Names, review digests and clue texts are not in it either. bankRevision() below names the five fields it hashes,
// so a clue-only change keeps the revision, the store, the MP3s and the URLs exactly as they were.
import { createHash } from 'node:crypto';

export const BANK_REVISION_KEY = 'spellingBankRevision';
const REVISION_PREFIX = 'spelling-';

const canonical = (rows) => rows.map((row) => JSON.stringify(row)).sort().join('\n');

/**
 * The revision of a set of cards ({ card_id, locale, word, example_sentence, category }) and, when given, the effective
 * clip mapping ({ track, speed, text, file }) their audio resolves to. JSON quoting keeps the encoding unambiguous (a
 * NUL separator could make two accepted banks share one digest); the clip mapping is what a store must actually contain.
 * A card's `clue`, and any other field a caller passes, is ignored: only the five names below are hashed.
 */
export function bankRevision(cards, clips = null) {
  const cardRows = cards.map((c) => [c.card_id, c.locale, c.word, c.example_sentence ?? '', c.category]);
  const clipRows = clips ? clips.map((c) => [c.track, c.speed, c.text, c.file]) : null;
  const payload = `${canonical(cardRows)}${clipRows ? `\n--clips--\n${canonical(clipRows)}` : ''}`;
  return `${REVISION_PREFIX}${createHash('sha1').update(payload).digest('hex').slice(0, 16)}`;
}

/** The revision stored with the live bank, or null before the first import. */
export function readBankRevision(db) {
  return db.prepare('SELECT value FROM app_settings WHERE key = ?').pluck().get(BANK_REVISION_KEY) ?? null;
}
