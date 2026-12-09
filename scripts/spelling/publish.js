// Publish a spelling word bank: validate the CSV, give every row its stable card id, render the audio the bank needs into
// an immutable per-revision store, then publish the cards and the revision pointer in one database transaction.
//
// The audio store (audio/spelling/<revision>/manifest.json and clips) is installed before that transaction commits, so a
// committed bank never names audio that is not on disk. A revision is immutable: a later import installs another store
// and never rewrites an older one, so a round pinned to an old revision keeps every clip it was opened with. The course
// renderer owns only the two-letter track directories at the audio root; it never sees or prunes this store.
// Authoring time only (an operator command); nothing here runs in the server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clipsForCards, readAudioOverrides, readPronunciations, spellingLookups } from '../../server/src/audio/clips.js';
import {
  isPlayableClip, manifestClip, readStoreManifest, resolveStoreClip, spellingClipFile, spellingStoreDir, storeFileForSource,
  storeInstalled,
} from '../../server/src/audio/store.js';
import { parseSpellingBank } from '../../server/src/spelling/bank.js';
import { spellingCardId } from '../../server/src/spelling/cards.js';
import { bankRevision, readBankRevision, BANK_REVISION_KEY } from '../../server/src/spelling/revision.js';
import { buildManifest, planRender, runRender } from '../render-audio/render.js';

export { bankRevision, readBankRevision, BANK_REVISION_KEY, spellingStoreDir };

const LIVE_COLUMNS = 'card_id, locale, word, example_sentence, category';

/** A bank that did not validate: `errors` are { line, field, reason } and nothing was written. */
export class SpellingBankError extends Error {
  constructor(errors) {
    super(`the spelling bank is invalid (${errors.length} error(s)); nothing was changed`);
    this.name = 'SpellingBankError';
    this.errors = errors;
  }
}

/** Audio that could not be rendered: `failures` are the renderer's { file, text, error } entries. */
export class SpellingRenderError extends Error {
  constructor(failures) {
    super(`audio could not be rendered (${failures.length} clip(s)); nothing was changed`);
    this.name = 'SpellingRenderError';
    this.failures = failures;
  }
}

/** Audio that does not resolve for every required lookup: `unresolved` are { track, speed, text, file, word, kind }. */
export class SpellingCoverageError extends Error {
  constructor(unresolved) {
    super(`audio for ${unresolved.length} required lookup(s) does not resolve in the bank's audio store; nothing was changed: ${unresolved.map(formatUnresolved).join(', ')}`);
    this.name = 'SpellingCoverageError';
    this.unresolved = unresolved;
  }
}

/** No usable clip-naming secret: without it the store would publish names a learner can derive from the word. */
export class SpellingNamingKeyError extends Error {
  constructor() {
    super('the spelling audio naming secret is missing or malformed (64 lowercase hex characters); nothing was changed');
    this.name = 'SpellingNamingKeyError';
  }
}

const NAMING_KEY = /^[0-9a-f]{64}$/;

/** Whether a clip-naming secret has the one accepted shape: 32 bytes as 64 lowercase hex characters. */
export const isNamingKey = (namingKey) => typeof namingKey === 'string' && NAMING_KEY.test(namingKey);

/** One unresolved required lookup, naming the card's word, its example when that is the text, and the speed. */
export const formatUnresolved = ({ word, kind, text, speed, track }) => (kind === 'example'
  ? `${word} example "${text}" (${track}, ${speed})`
  : `${word} (${track}, ${speed})`);

/** One line for a validation error, with its source line number. */
export const formatBankError = ({ line, field, reason }) => `line ${line}: ${field}: ${reason}`;

/** Validate a bank without touching anything; throws SpellingBankError instead of returning a failed result. */
export function validateBank(csvText, supportedLocales) {
  const parsed = parseSpellingBank(csvText, supportedLocales);
  if (!parsed.ok) throw new SpellingBankError(parsed.errors);
  return parsed.rows;
}

/** The card a parsed bank row names. `language` is what clipsForCards reads; `locale` is what the table stores. */
export function cardForRow(row) {
  return {
    card_id: spellingCardId({ locale: row.language, word: row.word }),
    locale: row.language,
    language: row.language,
    word: row.word,
    example_sentence: row.example_sentence === '' ? null : row.example_sentence,
    category: row.category,
  };
}

/** A live spelling_cards row as the clip collector reads it. */
export function cardFromLiveRow(row) {
  return {
    card_id: row.card_id,
    locale: row.locale,
    language: row.locale,
    word: row.word,
    example_sentence: row.example_sentence ?? null,
    category: row.category,
  };
}

/** Every live (not archived) card, in card-id order. */
export function readLiveCards(db) {
  return db.prepare(`SELECT ${LIVE_COLUMNS} FROM spelling_cards WHERE archived = 0 ORDER BY card_id`).all();
}

const sameCard = (a, b) => a.locale === b.locale && a.word === b.word
  && (a.example_sentence ?? '') === (b.example_sentence ?? '') && a.category === b.category;

/**
 * What an import would do: `added` (no live card), `updated` (same card id, changed example or category),
 * `unchanged` (identical live row) and `archived` (live rows the file no longer names).
 */
export function planBank(cards, liveRows) {
  const live = new Map(liveRows.map((row) => [row.card_id, cardFromLiveRow(row)]));
  const incoming = new Map(cards.map((card) => [card.card_id, card]));
  const added = [];
  const updated = [];
  const unchanged = [];
  for (const card of incoming.values()) {
    const current = live.get(card.card_id);
    if (!current) added.push(card);
    else if (sameCard(card, current)) unchanged.push(card);
    else updated.push({ ...card, current });
  }
  const archived = [...live.values()].filter((card) => !incoming.has(card.card_id));
  const next = [...incoming.values()];
  return { cards: next, added, updated, unchanged, archived };
}

/** Write a plan in one transaction: archive removed cards, insert added ones, update changed metadata, store the revision. */
export function applyBankPlan(db, plan, { now = () => new Date().toISOString(), hooks = {} } = {}) {
  const tx = db.transaction(() => {
    const stamp = now();
    const archive = db.prepare('UPDATE spelling_cards SET archived = 1, archived_at = ? WHERE card_id = ? AND archived = 0');
    for (const card of plan.archived) {
      if (archive.run(stamp, card.card_id).changes !== 1) {
        throw new Error(`card ${card.card_id} ("${card.word}") was no longer live; nothing was changed`);
      }
    }
    const insert = db.prepare(`INSERT INTO spelling_cards
      (card_id, locale, word, example_sentence, category, archived, created_at, archived_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, NULL)`);
    for (const card of plan.added) {
      insert.run(card.card_id, card.locale, card.word, card.example_sentence, card.category, stamp);
    }
    const update = db.prepare(`UPDATE spelling_cards SET locale = ?, word = ?, example_sentence = ?, category = ?
      WHERE card_id = ? AND archived = 0`);
    for (const card of plan.updated) {
      if (update.run(card.locale, card.word, card.example_sentence, card.category, card.card_id).changes !== 1) {
        throw new Error(`card ${card.card_id} ("${card.word}") was no longer live; nothing was changed`);
      }
    }
    hooks.beforeCommit?.({ plan, stamp });
    const live = readLiveCards(db);
    const revision = bankRevision(live, plan.clips);
    if (revision !== plan.revision) throw new Error(`bank revision mismatch after applying the plan: ${revision} != ${plan.revision}`);
    if (readBankRevision(db) !== revision) {
      db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'spelling:import')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
        .run(BANK_REVISION_KEY, revision, stamp);
    }
    return revision;
  });
  return tx.immediate();
}

/** A unique temporary sibling of a file: the final name appears only once its bytes are complete. */
const tempSibling = (file) => `${file}.${crypto.randomUUID()}.tmp`;

/**
 * Whether an installed store resolves every required lookup to its own playable clip, through the API's resolution
 * (manifest text → file, then a regular non-empty file on disk). A zero-length clip counts as missing.
 */
export const storeCovers = (dir, lookups) => {
  const manifest = readStoreManifest(dir);
  if (!manifest) return false;
  return lookups.every((c) => resolveStoreClip(dir, manifest, c.track, c.speed, c.text) === c.file);
};

/** The required lookups of `lookups` that the store at `dir` does not resolve to their own playable clip. */
const unresolvedInStore = (dir, lookups) => {
  const manifest = readStoreManifest(dir);
  return lookups.filter((c) => resolveStoreClip(dir, manifest, c.track, c.speed, c.text) !== c.file);
};

/** The required lookups a planned (in-memory) manifest does not map to their own file; bytes do not exist yet. */
const unresolvedInManifest = (manifest, lookups) => lookups.filter((c) => manifestClip(manifest, c.track, c.speed, c.text) !== c.file);

/**
 * The directory and file a pinned clip is staged from. The pin names a course (source) file; a sealed store maps that
 * source name to its own file through its manifest (`storeFileForSource`), so a pin survives a changed naming secret.
 * The size check is the one the course renderer makes, against the byte count of the manifest that owns the file.
 */
function pinnedSource(clip, sourceDirs) {
  const sourceFile = clip.sourceFile ?? clip.file;
  for (const dir of sourceDirs) {
    const manifest = readStoreManifest(dir);
    const file = storeFileForSource(manifest, sourceFile);
    if (isPlayableClip(path.join(dir, file), manifest?.files?.[file]?.bytes)) return { dir, file };
  }
  return null;
}

/**
 * Include the previously committed revision as an authoring source: course pruning may remove its root copy while
 * the immutable store still has the pinned take. The dry run and the staged copy resolve a pin through these same
 * ordered sources.
 */
function pinSourcesFor(audioDir, store, currentRevision) {
  return [audioDir, store, currentRevision ? spellingStoreDir(audioDir, currentRevision) : null].filter(Boolean);
}

function stagePinnedClips(clips, sourceDirs, targetDir) {
  const pins = clips.filter((clip) => clip.pinned).map((clip) => ({ clip, source: pinnedSource(clip, sourceDirs) }));
  const missing = pins.filter(({ source }) => !source).map(({ clip }) => clip);
  if (missing.length) return missing;
  for (const { clip, source } of pins) {
    const dest = path.join(targetDir, clip.file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(source.dir, source.file), dest);
  }
  return [];
}

/**
 * Record in the staged store manifest which course-named clip each file came from, before the store is installed. A later
 * import finds a pin in this store through `files[file].sourceFile` (`storeFileForSource`). Written like every other
 * manifest: a temporary sibling first, then a rename.
 */
function stampProvenance(stagedStore, clips) {
  const manifestFile = path.join(stagedStore, 'manifest.json');
  const manifest = readStoreManifest(stagedStore);
  if (!manifest) return;
  const sourceOf = new Map(clips.map((clip) => [clip.file, clip.sourceFile]));
  for (const [file, entry] of Object.entries(manifest.files ?? {})) {
    const sourceFile = sourceOf.get(file);
    if (!sourceFile) continue;
    manifest.files[file] = { ...(entry && typeof entry === 'object' ? entry : {}), sourceFile };
  }
  const temp = tempSibling(manifestFile);
  fs.writeFileSync(temp, JSON.stringify(manifest));
  fs.renameSync(temp, manifestFile);
}

const filesUnder = (dir, base = dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full, base) : [path.relative(base, full)];
  });
};

/**
 * Add every staged clip the installed store lacks or holds as an unusable (empty or non-regular) file. Each clip is
 * copied to a unique temporary sibling and renamed into place: an interrupted repair leaves the old file or the new one,
 * never a partial one, and the next import repairs the name the interruption left behind.
 * `hooks.copyFile` is the test seam for that interruption.
 */
function copyMissingFiles(from, to, hooks = {}) {
  const copyFile = hooks.copyFile ?? fs.copyFileSync;
  const installedManifest = readStoreManifest(to);
  for (const relative of filesUnder(from)) {
    if (relative === 'manifest.json') continue;
    const source = path.join(from, relative);
    const dest = path.join(to, relative);
    if (isPlayableClip(dest, installedManifest?.files?.[relative]?.bytes)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = tempSibling(dest);
    copyFile(source, temp);
    // a non-regular entry (say, a directory left by a broken tool) cannot be replaced by a rename alone
    if (fs.existsSync(dest) && !fs.statSync(dest).isFile()) fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(temp, dest);
  }
}

const mergedStoreManifest = (before, staged, storeDir) => {
  const merged = { version: before?.version ?? staged?.version ?? 1, voices: { ...(before?.voices ?? {}), ...(staged?.voices ?? {}) }, clips: {}, files: {} };
  for (const source of [before, staged]) {
    for (const [track, speeds] of Object.entries(source?.clips ?? {})) {
      for (const [speed, byText] of Object.entries(speeds ?? {})) {
        merged.clips[track] ??= {};
        (merged.clips[track][speed] ??= Object.create(null));
        // own keys only: a bank text is arbitrary, "__proto__" must stay an ordinary text key
        for (const [text, file] of Object.entries(byText ?? {})) merged.clips[track][speed][text] = file;
      }
    }
    Object.assign(merged.files, source?.files ?? {});
  }
  const namedFiles = new Set(Object.keys(merged.files));
  for (const speeds of Object.values(merged.clips)) {
    for (const byText of Object.values(speeds)) for (const file of Object.values(byText)) namedFiles.add(file);
  }
  // An entry keeps every field it had (a sealed name's `sourceFile` included); only its byte count is measured afresh.
  for (const file of namedFiles) {
    try {
      merged.files[file] = { ...(merged.files[file] && typeof merged.files[file] === 'object' ? merged.files[file] : {}), bytes: fs.statSync(path.join(storeDir, file)).size };
    } catch { /* installation verification rejects missing named files */ }
  }
  return merged;
};

/**
 * Install a fully rendered store atomically. An installed store for the same revision wins; if it is present but does
 * not yet resolve every required lookup, the staged clips are added to it (never deleting an old revision) and its
 * manifest is replaced atomically. `lookups` are the required (track, speed, text, file) rows, not the physical list.
 */
function installStore(stagedStore, finalStore, hooks, lookups) {
  fs.mkdirSync(path.dirname(finalStore), { recursive: true });
  hooks.beforeStoreInstall?.({ finalStore });
  if (!fs.existsSync(finalStore)) {
    try {
      fs.renameSync(stagedStore, finalStore);
      return true;
    } catch (err) {
      if (!['EEXIST', 'ENOTEMPTY', 'EISDIR'].includes(err.code)) throw err;
    }
  }
  if (storeCovers(finalStore, lookups)) return false;
  copyMissingFiles(stagedStore, finalStore, hooks);
  const manifestFile = path.join(finalStore, 'manifest.json');
  const merged = JSON.stringify(mergedStoreManifest(readStoreManifest(finalStore), readStoreManifest(stagedStore), finalStore));
  const temp = tempSibling(manifestFile);
  fs.writeFileSync(temp, merged);
  hooks.beforeManifestRename?.({ file: manifestFile, temp });
  fs.renameSync(temp, manifestFile);
  if (!storeCovers(finalStore, lookups)) throw new Error(`bank store ${finalStore} is still incomplete after rendering`);
  return true;
}

/**
 * Validate and publish one bank.
 *
 * @param db            better-sqlite3 handle with migration 023 applied
 * @param csvText       the UTF-8 CSV text
 * @param namingKey     the clip-naming secret (64 lowercase hex characters, ANZO_SPELLING_AUDIO_SECRET); required
 * @param supportedLocales allowed language tags (e.g. ['de-AT'])
 * @param voices        content/voices.json (the target track needs an entry, or rendering fails loudly)
 * @param audioDir      the live audio directory (the spelling stores live below audio/spelling/)
 * @param contentDir    content/ (audio overrides and the pronunciation lexicon); null for none
 * @param render        runRender, injectable for tests
 * @param planClips     planRender, for the dry-run report
 * @param dryRun        report the plan and the clips to render, without writing or rendering anything
 * @param hooks         test seams: beforeCommit({ plan, stamp }) inside the transaction; beforeStoreInstall(),
 *                      afterStoreInstall(), beforeManifestRename({ file, temp }), copyFile(from, to)
 */
export async function publishSpellingBank({
  db, csvText, namingKey, supportedLocales, voices, audioDir, contentDir = null,
  synthesizer, encode, modelPath, render = runRender, planClips = planRender,
  now = () => new Date().toISOString(), dryRun = false, hooks = {}, log = () => {},
}) {
  // Never generate or default it: a missing secret would publish names a learner can derive from a word.
  if (!isNamingKey(namingKey)) throw new SpellingNamingKeyError();
  const cards = validateBank(csvText, supportedLocales).map(cardForRow);
  const liveRows = readLiveCards(db);
  const plan = planBank(cards, liveRows);
  const overrides = contentDir ? readAudioOverrides(contentDir) : null;
  const lexicon = contentDir ? readPronunciations(contentDir) : null;
  // Sealed names: a clip's course name hashes its text and public settings, so it must not name a bank word. From here on
  // `file` is the opaque store name (revision, render, store, manifest, coverage); `sourceFile` is the course name a pin is
  // found by in the course root or in an earlier store.
  const sealed = (clip) => ({ ...clip, sourceFile: clip.file, file: spellingClipFile(namingKey, clip.file) });
  const cardClips = clipsForCards(plan.cards, voices, overrides, lexicon).map(sealed);
  // The required lookups come from the cards (word and example, normal and slow), never from the deduplicated render
  // list: two lookups that name one physical clip both have to resolve before the pointer may move.
  const lookups = spellingLookups(plan.cards, voices, overrides, lexicon).map(sealed);
  // The publication identity is the cards plus the lookups they actually resolve to: a changed voice, lexicon or
  // override that moves a file must not reuse the old store, while identical inputs are still idempotent.
  plan.revision = bankRevision(plan.cards, lookups);
  plan.clips = lookups;
  plan.currentRevision = readBankRevision(db);
  const store = spellingStoreDir(audioDir, plan.revision);
  const pinSources = pinSourcesFor(audioDir, store, plan.currentRevision);
  const alreadyInstalled = storeInstalled(store) && storeCovers(store, lookups);
  const summary = {
    total: plan.cards.length,
    added: plan.added.length,
    updated: plan.updated.length,
    archived: plan.archived.length,
    unchanged: plan.unchanged.length,
    addedWords: plan.added.map((c) => c.word),
    updatedWords: plan.updated.map((c) => c.word),
    archivedWords: plan.archived.map((c) => c.word),
  };

  if (dryRun) {
    // The plan looks at the named clips and the target store only: an opaque name means nothing in the course root, so the
    // pin check goes through `pinnedSource` (the same resolver the staged copy uses) and never through the target store.
    const planned = planClips(cardClips, store);
    const lostPins = cardClips.filter((c) => c.pinned && !pinnedSource(c, pinSources));
    if (lostPins.length) throw new SpellingRenderError(lostPins.map((c) => ({ ...c, error: 'pinned clip is missing' })));
    // Fail closed on the mapping too, before rendering: the planned store manifest must carry every required lookup.
    const unresolved = unresolvedInManifest(buildManifest(cardClips, voices, {}), lookups);
    if (unresolved.length) throw new SpellingCoverageError(unresolved);
    const installedManifest = readStoreManifest(store);
    const renderByFile = new Map(planned.render.map((clip) => [clip.file, clip]));
    const clipsByFile = new Map(cardClips.map((clip) => [clip.file, clip]));
    for (const lookup of lookups) {
      if (resolveStoreClip(store, installedManifest, lookup.track, lookup.speed, lookup.text) === lookup.file) continue;
      const clip = clipsByFile.get(lookup.file);
      if (clip && !clip.pinned) renderByFile.set(clip.file, clip);
    }
    return {
      ok: true, dryRun: true, summary, revision: plan.revision, currentRevision: plan.currentRevision,
      clipsToRender: [...renderByFile.values()], clipsToDelete: [], clips: cardClips.length, storeInstalled: alreadyInstalled,
    };
  }

  let rendered = { rendered: 0 };
  fs.mkdirSync(audioDir, { recursive: true });
  // The stage lives inside the spelling parent, next to the revision stores it becomes: on an installation audio/ itself
  // belongs to the code owner and only audio/spelling/ is writable for the import that runs as the service user.
  const spellingDir = path.join(audioDir, 'spelling');
  if (!alreadyInstalled) fs.mkdirSync(spellingDir, { recursive: true });
  const stageRoot = alreadyInstalled ? null : fs.mkdtempSync(path.join(spellingDir, '.spelling-publish-'));
  try {
    if (!alreadyInstalled) {
      const stagedStore = path.join(stageRoot, 'store');
      const lostPins = stagePinnedClips(cardClips, pinSources, stagedStore);
      if (lostPins.length) throw new SpellingRenderError(lostPins.map((c) => ({ ...c, error: 'pinned clip is missing (restore it from a backup, or remove its pin)' })));
      log(`rendering ${cardClips.length} clip(s) for bank revision ${plan.revision}`);
      rendered = await render({ clips: cardClips, voices, audioDir: stagedStore, synthesizer, encode, modelPath, log });
      const failed = rendered.failed ?? [];
      if (failed.length) throw new SpellingRenderError(failed);
      // The installed manifest must let a later import find a pin in this store, whatever the secret is by then.
      stampProvenance(stagedStore, cardClips);
      if (!installStore(stagedStore, store, hooks, lookups)) log(`bank revision ${plan.revision} was already installed`);
    }
    hooks.afterStoreInstall?.({ finalStore: store });
    // Fail closed before the pointer moves: every required lookup, for every card's word and example at normal and slow
    // speed, must resolve in the store this revision names, through the exact resolution the API serves.
    const unresolved = unresolvedInStore(store, lookups);
    if (unresolved.length) throw new SpellingCoverageError(unresolved);

    // The store is complete before this transaction commits: a committed revision always has its clips.
    const revision = applyBankPlan(db, plan, { now, hooks });
    return {
      ok: true, dryRun: false, summary, revision, currentRevision: plan.currentRevision,
      rendered: rendered.rendered ?? 0, clips: cardClips.length, store,
    };
  } finally {
    if (stageRoot) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
      // A failed import left no store: take the spelling parent with it, so it changed nothing on disk either.
      try { fs.rmdirSync(spellingDir); } catch { /* a store lives here (or it is gone already) */ }
    }
  }
}
