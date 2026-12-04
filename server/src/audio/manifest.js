// Runtime side of audio: read the pre-rendered audio/manifest.json and resolve text -> URL.
// Nothing here synthesizes; a missing manifest or clip simply yields no URL.
import fs from 'node:fs';
import path from 'node:path';
import { clipsForPacks, normalizeText, readAudioOverrides, readPronunciations } from './clips.js';

const EMPTY = { clips: {}, files: {}, voices: {} };
const REVISION_PATH = /^[A-Za-z0-9_-]+$/;

const tableExists = (db, name) => {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false;
  }
};
const columnsOf = (db, name) => {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => row.name));
  } catch {
    return new Set();
  }
};
const readManifest = (audioDir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(audioDir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
};
const spellingKeyOf = (revision) => {
  const legacy = typeof revision === 'string' && /^sha1:([a-f0-9]{40})$/.exec(revision);
  return legacy ? `legacy-${legacy[1]}` : typeof revision === 'string' && REVISION_PATH.test(revision) ? revision : null;
};
const spellingStoreDir = (audioDir, revision) => {
  const key = spellingKeyOf(revision);
  return key ? path.join(audioDir, 'spelling', key) : null;
};
const storeInstalled = (audioDir, revision) => {
  const dir = spellingStoreDir(audioDir, revision);
  return Boolean(dir && fs.existsSync(path.join(dir, 'manifest.json')));
};
/** The root lookup a legacy word had before the course render: its own map first, then an older merged manifest. */
const legacyClipFile = (manifest, track, speed, text) =>
  manifest.legacyClips?.[track]?.[speed]?.[text] ?? manifest.clips?.[track]?.[speed]?.[text];
/** Run a set of reads on one SQLite snapshot; a plain mock without transactions still runs it once. */
const readSnapshot = (db, fn) => (typeof db?.transaction === 'function' ? db.transaction(fn).deferred() : fn());

/**
 * The course-root clips still needed by a bank that has no immutable store yet: an open round (its pinned cards, or its
 * card ids on a pre-025 schema) and the live bank before its one-time re-import. `sha1:` is not special here: a
 * `spelling-…` revision without a store is just as much a legacy bank, so the root manifest keeps serving it.
 * Read-only: the service and the renderer both call it, and only the renderer uses the returned set to keep those files
 * through a course prune. Paths are relative to `audioDir`, exactly as the renderer names them. All database reads
 * (open rounds, live cards and the committed pointer) happen on one snapshot, so an import cannot commit between them.
 */
export function legacyAudioFiles(db, { audioDir, manifest = null, present = null } = {}) {
  const files = new Set();
  if (!db?.prepare) return files;
  const audioManifest = manifest ?? readManifest(audioDir);
  if (!audioManifest) return files;
  const onDisk = present ?? new Set(Object.keys(audioManifest.files || {}).filter((file) => fs.existsSync(path.join(audioDir, file))));
  const addCards = (cards) => {
    for (const card of cards ?? []) {
      if (!card) continue;
      let track;
      try { track = String(card.locale).slice(0, 2).toLowerCase(); } catch { continue; }
      for (const text of [card.word, card.exampleSentence ?? card.example_sentence]) {
        if (!text) continue;
        const key = normalizeText(text);
        for (const speed of ['normal', 'slow']) {
          const file = legacyClipFile(audioManifest, track, speed, key);
          if (file && onDisk.has(file)) files.add(file);
        }
      }
    }
  };
  const cardsForIds = (ids) => {
    if (!tableExists(db, 'spelling_cards')) return [];
    const statement = db.prepare(`SELECT card_id AS cardId, locale, word, example_sentence AS exampleSentence
                                  FROM spelling_cards WHERE card_id = ?
                                  ORDER BY archived, id DESC LIMIT 1`);
    return ids.map((id) => statement.get(id)).filter(Boolean);
  };

  readSnapshot(db, () => {
    if (tableExists(db, 'spelling_runs')) {
      const columns = columnsOf(db, 'spelling_runs');
      const hasPinned = columns.has('pinned_cards');
      const runs = db.prepare(`SELECT bank_revision, card_ids${hasPinned ? ', pinned_cards' : ''}
                               FROM spelling_runs WHERE finished_at IS NULL`).all();
      for (const run of runs) {
        if (run.bank_revision && storeInstalled(audioDir, run.bank_revision)) continue;
        if (hasPinned && run.pinned_cards) {
          try { addCards(Object.values(JSON.parse(run.pinned_cards))); } catch { /* an unreadable pin cannot be served */ }
        } else {
          try { addCards(cardsForIds(JSON.parse(run.card_ids || '[]'))); } catch { /* no pinned cards to preserve */ }
        }
      }
    }

    if (tableExists(db, 'spelling_cards')) {
      const live = db.prepare(`SELECT card_id AS cardId, locale, word, example_sentence AS exampleSentence
                               FROM spelling_cards WHERE archived = 0`).all();
      if (live.length) {
        const committed = tableExists(db, 'app_settings')
          ? db.prepare('SELECT value FROM app_settings WHERE key = ?').pluck().get('spellingBankRevision')
          : null;
        if (!committed || !storeInstalled(audioDir, committed)) addCards(live);
      }
    }
  });
  return files;
}

/**
 * @returns {{ url(track, speed, text): string|null, both(track, text): {audio, audioSlow}, loaded: boolean, missing: number, expected: number, present: number, voices: object }}
 */
export function loadAudio({ audioDir, contentDir, content, logger }) {
  let manifest = EMPTY;
  let loaded = false;
  const manifestPath = path.join(audioDir, 'manifest.json');
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    loaded = true;
  } catch (err) {
    logger?.warn({ manifestPath, error: err.code || err.message }, 'no audio manifest; speaker buttons stay hidden (run npm run audio:render)');
  }

  // Only files that are really on disk get a URL.
  const present = new Set(Object.keys(manifest.files || {}).filter((f) => fs.existsSync(path.join(audioDir, f))));

  const url = (track, speed, text) => {
    if (text == null) return null;
    const file = manifest.clips?.[track]?.[speed]?.[normalizeText(text)];
    return file && present.has(file) ? `/audio/${file}` : null;
  };
  // A legacy spelling word keeps the take it had before a course render moved the same text to another voice. It lives
  // in its own map, so the course path above never resolves it; an older manifest without that map falls back to clips.
  const legacyUrl = (track, speed, text) => {
    if (text == null) return null;
    const file = legacyClipFile(manifest, track, speed, normalizeText(text));
    return file && present.has(file) ? `/audio/${file}` : null;
  };
  // role 'dialogue': speaker B of a dialogue, in the course's second voice (clips under the speeds dialogue-normal/-slow)
  const both = (track, text, role) => (role === 'dialogue'
    ? { audio: url(track, 'dialogue-normal', text), audioSlow: url(track, 'dialogue-slow', text) }
    : { audio: url(track, 'normal', text), audioSlow: url(track, 'slow', text) });

  // Published spelling banks live in their own immutable store per revision (scripts/spelling/publish.js), below
  // audio/spelling/<revision>/; the course manifest above is never asked to know them. The map keeps a successful
  // store manifest for the process lifetime - a revision never changes - and a missing one is re-read, so an import
  // that publishes while the server runs becomes serveable without a restart. A pre-store bank (or a run pinned before
  // this change) still resolves through the course manifest, which is how it was served all along.
  const spellingManifests = new Map();
  const spellingStore = (revision) => {
    const key = spellingKeyOf(revision);
    if (!key) return null;
    const dir = path.join(audioDir, 'spelling', key);
    if (spellingManifests.has(revision)) return { dir, manifest: spellingManifests.get(revision) };
    try {
      const storeManifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      spellingManifests.set(revision, storeManifest);
      return { dir, manifest: storeManifest };
    } catch {
      return null;
    }
  };
  const spellingUrl = (revision, track, speed, text) => {
    if (text == null) return null;
    const store = spellingStore(revision);
    if (!store) return legacyUrl(track, speed, text);
    const key = normalizeText(text);
    const file = store.manifest.clips?.[track]?.[speed]?.[key];
    const revisionKey = spellingKeyOf(revision);
    return file && fs.existsSync(path.join(store.dir, file)) ? `/audio/spelling/${revisionKey}/${file}` : null;
  };
  const spellingBoth = (revision, track, text) => ({
    audio: spellingUrl(revision, track, 'normal', text),
    audioSlow: spellingUrl(revision, track, 'slow', text),
  });

  // Which clips the current content needs, per content/voices.json, and how many the manifest lacks.
  let voices = {};
  try {
    voices = JSON.parse(fs.readFileSync(path.join(contentDir, 'voices.json'), 'utf8'));
  } catch {
    /* no voices.json: nothing is expected */
  }
  const packs = content ? [...content.packs.values()].map((p) => ({ ...p.pack, target: p.target ?? p.pack.track })) : [];
  let expected = [];
  let expectedError = null;
  try {
    expected = Object.keys(voices).length ? clipsForPacks(packs, voices, readAudioOverrides(contentDir), readPronunciations(contentDir)) : [];
  } catch (err) {
    // a malformed content/pronunciations.json or audio-overrides.json: /api/health says so, never a quiet green
    expectedError = err.message;
    logger?.error({ error: err.message }, 'cannot compute expected audio clips');
  }
  // Compare the URL the course would actually play with the expected file, not merely that some URL exists: a stale
  // take (the text resolves to another recording) is a health problem, never a quiet green.
  const missingClips = expected.filter((c) => url(c.track, c.speed, c.text) !== `/audio/${c.file}`);

  return {
    url,
    both,
    spellingBoth,
    legacyAudioFiles: (db) => legacyAudioFiles(db, { audioDir, manifest, present }),
    voices,
    loaded,
    // every clip the content needs that can be played now, as clipsForPacks describes it (Admin → Listen check samples them)
    clips: expected.filter((c) => present.has(c.file) && url(c.track, c.speed, c.text) === `/audio/${c.file}`).map((c) => ({
      ...c,
      // rendered with a seed (a seeded take: audio/manifest.json → files[file].seed): the Listen check serves those first
      ...(manifest.files?.[c.file]?.seed !== undefined ? { seeded: true } : {}),
    })),
    expected: expected.length,
    expectedError,
    present: present.size,
    missing: missingClips.length,
    missingByTrack: missingClips.reduce((m, c) => ({ ...m, [c.track]: (m[c.track] || 0) + 1 }), {}),
  };
}
