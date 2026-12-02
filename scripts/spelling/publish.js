// Publish a spelling word bank: validate the CSV, give every row its stable card id, render the audio the bank needs into
// an immutable per-revision store, then publish the cards and the revision pointer in one database transaction.
//
// The audio store (audio/spelling/<revision>/manifest.json and clips) is installed before that transaction commits, so a
// committed bank never names audio that is not on disk. A revision is immutable: a later import installs another store
// and never rewrites an older one, so a round pinned to an old revision keeps every clip it was opened with. The course
// renderer owns only the two-letter track directories at the audio root; it never sees or prunes this store.
// Authoring time only (an operator command); nothing here runs in the server.
import fs from 'node:fs';
import path from 'node:path';
import { clipsForCards, readAudioOverrides, readPronunciations } from '../../server/src/audio/clips.js';
import { parseSpellingBank } from '../../server/src/spelling/bank.js';
import { spellingCardId } from '../../server/src/spelling/cards.js';
import { bankRevision, readBankRevision, BANK_REVISION_KEY } from '../../server/src/spelling/revision.js';
import { planRender, runRender } from '../render-audio/render.js';

export { bankRevision, readBankRevision, BANK_REVISION_KEY };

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

/** The immutable audio store of one published bank revision. */
export const spellingStoreDir = (audioDir, revision) => path.join(audioDir, 'spelling', revision);

const storeInstalled = (dir) => fs.existsSync(path.join(dir, 'manifest.json'));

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

/** A store's manifest, or null when it is absent or unreadable. */
const readStoreManifest = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
};

/** Whether a store manifest names every clip this bank needs and every named file is on disk. */
export const storeCovers = (dir, clips) => {
  const manifest = readStoreManifest(dir);
  if (!manifest) return false;
  return clips.every((c) => manifest.clips?.[c.track]?.[c.speed]?.[c.text] === c.file
    && fs.existsSync(path.join(dir, c.file)));
};

/** Copy the pinned takes a render will reuse from their authoring source into the empty stage (never render them again). */
function stagePinnedClips(clips, sourceDirs, targetDir) {
  const missing = [];
  for (const clip of clips) {
    if (!clip.pinned) continue;
    const dest = path.join(targetDir, clip.file);
    if (fs.existsSync(dest)) continue;
    const source = sourceDirs.map((dir) => path.join(dir, clip.file)).find((file) => fs.existsSync(file));
    if (!source) {
      missing.push(clip);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(source, dest);
  }
  return missing;
}

const filesUnder = (dir, base = dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full, base) : [path.relative(base, full)];
  });
};

/** Add every file the staged store has and the target lacks; an existing file with the same content-addressed name is kept. */
function copyMissingFiles(from, to) {
  for (const relative of filesUnder(from)) {
    if (relative === 'manifest.json') continue;
    const dest = path.join(to, relative);
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(from, relative), dest);
  }
}

const mergedStoreManifest = (before, staged) => {
  const merged = { version: before?.version ?? staged?.version ?? 1, voices: { ...(before?.voices ?? {}), ...(staged?.voices ?? {}) }, clips: {}, files: {} };
  for (const source of [before, staged]) {
    for (const [track, speeds] of Object.entries(source?.clips ?? {})) {
      for (const [speed, byText] of Object.entries(speeds ?? {})) {
        merged.clips[track] ??= {};
        merged.clips[track][speed] ??= {};
        Object.assign(merged.clips[track][speed], byText ?? {});
      }
    }
    Object.assign(merged.files, source?.files ?? {});
  }
  return merged;
};

/**
 * Install a fully rendered store atomically. An installed store for the same revision wins; if it is present but does
 * not yet cover every clip this bank needs, the staged clips are added to it (never deleting an old revision) and its
 * manifest is replaced atomically.
 */
function installStore(stagedStore, finalStore, hooks, clips) {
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
  if (storeCovers(finalStore, clips)) return false;
  copyMissingFiles(stagedStore, finalStore);
  const manifestFile = path.join(finalStore, 'manifest.json');
  fs.writeFileSync(`${manifestFile}.tmp`, JSON.stringify(mergedStoreManifest(readStoreManifest(finalStore), readStoreManifest(stagedStore))));
  fs.renameSync(`${manifestFile}.tmp`, manifestFile);
  if (!storeCovers(finalStore, clips)) throw new Error(`bank store ${finalStore} is still incomplete after rendering`);
  return true;
}

/**
 * Validate and publish one bank.
 *
 * @param db            better-sqlite3 handle with migration 023 applied
 * @param csvText       the UTF-8 CSV text
 * @param supportedLocales allowed language tags (e.g. ['de-AT'])
 * @param voices        content/voices.json (the target track needs an entry, or rendering fails loudly)
 * @param audioDir      the live audio directory (the spelling stores live below audio/spelling/)
 * @param contentDir    content/ (audio overrides and the pronunciation lexicon); null for none
 * @param render        runRender, injectable for tests
 * @param planClips     planRender, for the dry-run report
 * @param dryRun        report the plan and the clips to render, without writing or rendering anything
 * @param hooks         test seams: beforeCommit({ plan, stamp }) inside the transaction; beforeStoreInstall()
 */
export async function publishSpellingBank({
  db, csvText, supportedLocales, voices, audioDir, contentDir = null,
  synthesizer, encode, modelPath, render = runRender, planClips = planRender,
  now = () => new Date().toISOString(), dryRun = false, hooks = {}, log = () => {},
}) {
  const cards = validateBank(csvText, supportedLocales).map(cardForRow);
  const liveRows = readLiveCards(db);
  const plan = planBank(cards, liveRows);
  const overrides = contentDir ? readAudioOverrides(contentDir) : null;
  const lexicon = contentDir ? readPronunciations(contentDir) : null;
  const cardClips = clipsForCards(plan.cards, voices, overrides, lexicon);
  // The publication identity is the cards plus the clips they actually resolve to: a changed voice, lexicon or override
  // that moves a file must not reuse the old store, while identical inputs are still idempotent.
  plan.revision = bankRevision(plan.cards, cardClips);
  plan.clips = cardClips;
  plan.currentRevision = readBankRevision(db);
  const store = spellingStoreDir(audioDir, plan.revision);
  const alreadyInstalled = storeInstalled(store) && storeCovers(store, cardClips);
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
    // The same pin check the render will do: a pin may live in the course root (or an existing store), never in the stage.
    const planned = planClips(cardClips, store, { pinSource: audioDir });
    if (planned.lostPins.length) throw new SpellingRenderError(planned.lostPins.map((c) => ({ ...c, error: 'pinned clip is missing' })));
    return {
      ok: true, dryRun: true, summary, revision: plan.revision, currentRevision: plan.currentRevision,
      clipsToRender: planned.render, clipsToDelete: [], clips: cardClips.length, storeInstalled: alreadyInstalled,
    };
  }

  let rendered = { rendered: 0 };
  fs.mkdirSync(audioDir, { recursive: true });
  const stageRoot = alreadyInstalled ? null : fs.mkdtempSync(path.join(audioDir, '.spelling-publish-'));
  try {
    if (!alreadyInstalled) {
      const stagedStore = path.join(stageRoot, 'store');
      const lostPins = stagePinnedClips(cardClips, [audioDir, store], stagedStore);
      if (lostPins.length) throw new SpellingRenderError(lostPins.map((c) => ({ ...c, error: 'pinned clip is missing (restore it from a backup, or remove its pin)' })));
      log(`rendering ${cardClips.length} clip(s) for bank revision ${plan.revision}`);
      rendered = await render({ clips: cardClips, voices, audioDir: stagedStore, synthesizer, encode, modelPath, log });
      const failed = rendered.failed ?? [];
      if (failed.length) throw new SpellingRenderError(failed);
      if (!installStore(stagedStore, store, hooks, cardClips)) log(`bank revision ${plan.revision} was already installed`);
    }

    // The store is complete before this transaction commits: a committed revision always has its clips.
    const revision = applyBankPlan(db, plan, { now, hooks });
    return {
      ok: true, dryRun: false, summary, revision, currentRevision: plan.currentRevision,
      rendered: rendered.rendered ?? 0, clips: cardClips.length, store,
    };
  } finally {
    if (stageRoot) fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}
