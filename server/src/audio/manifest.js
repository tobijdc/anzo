// Runtime side of audio: read the pre-rendered audio/manifest.json and resolve text -> URL.
// Nothing here synthesizes; a missing manifest or clip simply yields no URL.
import fs from 'node:fs';
import path from 'node:path';
import { clipsForPacks, normalizeText, readAudioOverrides, readPronunciations } from './clips.js';

const EMPTY = { clips: {}, files: {}, voices: {} };
const REVISION_PATH = /^[A-Za-z0-9_-]+$/;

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
  const spellingKey = (revision) => {
    const legacy = typeof revision === 'string' && /^sha1:([a-f0-9]{40})$/.exec(revision);
    return legacy ? `legacy-${legacy[1]}` : typeof revision === 'string' && REVISION_PATH.test(revision) ? revision : null;
  };
  const spellingStore = (revision) => {
    const key = spellingKey(revision);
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
    if (!store) return url(track, speed, text);
    const key = normalizeText(text);
    const file = store.manifest.clips?.[track]?.[speed]?.[key];
    const revisionKey = spellingKey(revision);
    return file && fs.existsSync(path.join(store.dir, file)) ? `/audio/spelling/${revisionKey}/${file}` : null;
  };
  const preserveLegacyRuns = (db) => {
    const preserveFiles = new Set();
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'spelling_runs'").get()) return preserveFiles;
    const runs = db.prepare(`SELECT bank_revision, pinned_cards FROM spelling_runs
                             WHERE finished_at IS NULL AND bank_revision GLOB 'sha1:*'`).all();
    const cardsByRevision = new Map();
    for (const run of runs) {
      const key = spellingKey(run.bank_revision);
      if (!key) continue;
      const cards = cardsByRevision.get(key) ?? new Map();
      for (const card of Object.values(JSON.parse(run.pinned_cards || '{}'))) cards.set(`${card.locale}\u0000${card.word}\u0000${card.exampleSentence ?? ''}`, card);
      cardsByRevision.set(key, cards);
    }
    for (const [key, cardsForRevision] of cardsByRevision) {
      const dir = path.join(audioDir, 'spelling', key);
      const installStore = !fs.existsSync(path.join(dir, 'manifest.json'));
      let storedManifest = null;
      if (!installStore) {
        try { storedManifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { /* use the course manifest */ }
      }
      const clips = {};
      const files = {};
      for (const card of cardsForRevision.values()) {
        let track;
        try { track = card.locale.slice(0, 2).toLowerCase(); } catch { continue; }
        for (const [speed, text] of [['normal', card.word], ['slow', card.word], ['normal', card.exampleSentence], ['slow', card.exampleSentence]]) {
          if (!text) continue;
          const keyText = normalizeText(text);
          let source = manifest.clips?.[track]?.[speed]?.[keyText];
          if (!source || !present.has(source)) {
            source = storedManifest?.clips?.[track]?.[speed]?.[keyText];
            if (!source || !fs.existsSync(path.join(dir, source))) continue;
          }
          const relative = path.join(track, path.basename(source));
          preserveFiles.add(relative);
          if (!installStore) continue;
          fs.mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
          fs.copyFileSync(path.join(audioDir, source), path.join(dir, relative));
          clips[track] ??= {};
          clips[track][speed] ??= {};
          clips[track][speed][keyText] = relative;
          files[relative] = manifest.files?.[source] ?? {};
        }
      }
      if (installStore) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ clips, files, voices: {} }));
      }
    }
    return preserveFiles;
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
  const missingClips = expected.filter((c) => !present.has(c.file) || url(c.track, c.speed, c.text) === null);

  return {
    url,
    both,
    spellingBoth,
    preserveLegacyRuns,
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
