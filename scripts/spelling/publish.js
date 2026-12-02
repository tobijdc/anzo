// Publish a spelling word bank: validate the CSV, give every row its stable card id, render the audio the bank needs,
// and publish the cards in one database transaction. The bank's revision (a hash of the live rows) is stored in
// app_settings in that transaction, with a superset audio manifest keeping the old bank playable until commit.
//
// Render the union of the previous live cards and new rows first, publish a superset manifest before the transaction,
// then trim only the staged manifest. The old bank remains playable throughout publication.
// Authoring time only (an operator command); nothing here runs in the server.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clipsForCards, readAudioOverrides, readPronunciations } from '../../server/src/audio/clips.js';
import { parseSpellingBank } from '../../server/src/spelling/bank.js';
import { spellingCardId } from '../../server/src/spelling/cards.js';
import { planRender, runRender } from '../render-audio/render.js';

export const BANK_REVISION_KEY = 'spellingBankRevision';
const REVISION_PREFIX = 'spelling-';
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

/** The revision of a set of cards: stable for the same identity and metadata, and independent of their order. */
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
  return {
    cards: next,
    added,
    updated,
    unchanged,
    archived,
    revision: bankRevision(next),
    currentRevision: liveRows.length ? bankRevision([...live.values()]) : null,
  };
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
    const revision = bankRevision(live);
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

const byFile = (a, b) => a.file.localeCompare(b.file);
const mergeClips = (...lists) => {
  const clips = new Map();
  for (const list of lists) for (const clip of list) if (!clips.has(clip.file)) clips.set(clip.file, clip);
  return [...clips.values()].sort(byFile);
};

/** Distinct card views for the transition render: an edited row's old and new example are both needed until the commit. */
function unionCards(...lists) {
  const cards = new Map();
  for (const list of lists) for (const card of list) {
    const key = [card.card_id, card.locale, card.word, card.example_sentence ?? '', card.category].join('\u0000');
    if (!cards.has(key)) cards.set(key, card);
  }
  return [...cards.values()];
}

const sameFiles = (a, b) => a.length === b.length && a.every((clip, i) => clip.file === b[i].file);

function unionAudioManifests(previous, next) {
  const clips = structuredClone(previous?.clips ?? {});
  for (const [track, speeds] of Object.entries(next.clips ?? {})) {
    clips[track] ??= {};
    for (const [speed, entries] of Object.entries(speeds)) {
      clips[track][speed] = { ...(clips[track][speed] ?? {}), ...entries };
    }
  }
  return {
    version: next.version,
    voices: { ...(previous?.voices ?? {}), ...(next.voices ?? {}) },
    clips,
    files: { ...(previous?.files ?? {}), ...(next.files ?? {}) },
  };
}

/**
 * Validate and publish one bank.
 *
 * @param db            better-sqlite3 handle with migration 023 applied
 * @param csvText       the UTF-8 CSV text
 * @param supportedLocales allowed language tags (e.g. ['de-AT'])
 * @param voices        content/voices.json (the target track needs an entry, or rendering fails loudly)
 * @param audioDir      the live audio directory (manifest.json and <track>/*.mp3)
 * @param contentDir    content/ (audio overrides and the pronunciation lexicon); null for none
 * @param baseClips     the pack clips the manifest must keep, or a function returning them (called after validation)
 * @param render        runRender, injectable for tests
 * @param planClips     planRender, for the dry-run report
 * @param dryRun        report the plan and the clips to render, without writing or rendering anything
 * @param hooks         test seam: beforeCommit({ plan, stamp }) runs inside the transaction
 */
export async function publishSpellingBank({
  db, csvText, supportedLocales, voices, audioDir, contentDir = null, baseClips = [],
  synthesizer, encode, modelPath, render = runRender, planClips = planRender,
  now = () => new Date().toISOString(), dryRun = false, hooks = {}, log = () => {},
}) {
  const cards = validateBank(csvText, supportedLocales).map(cardForRow);
  const liveRows = readLiveCards(db);
  const plan = planBank(cards, liveRows);
  const base = typeof baseClips === 'function' ? baseClips() : baseClips;
  const overrides = contentDir ? readAudioOverrides(contentDir) : null;
  const lexicon = contentDir ? readPronunciations(contentDir) : null;
  const cardClips = clipsForCards(plan.cards, voices, overrides, lexicon);
  const finalClips = mergeClips(base, cardClips);
  const transitionClips = mergeClips(base, clipsForCards(unionCards(plan.cards, liveRows.map(cardFromLiveRow)), voices, overrides, lexicon));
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
    const planned = planClips(finalClips, audioDir);
    if (planned.lostPins.length) throw new SpellingRenderError(planned.lostPins.map((c) => ({ ...c, error: 'pinned clip is missing' })));
    return {
      ok: true, dryRun: true, summary, revision: plan.revision, currentRevision: readBankRevision(db),
      clipsToRender: planned.render, clipsToDelete: planned.orphans, clips: finalClips.length,
    };
  }

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-import-'));
  const stagedAudioDir = path.join(stageRoot, 'audio');
  const publishFile = (source, destination) => {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const part = `${destination}.spelling-import.part`;
    fs.copyFileSync(source, part);
    fs.renameSync(part, destination);
  };
  const publishBytes = (bytes, destination, beforeRename = null) => {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const part = `${destination}.spelling-import.part`;
    try {
      fs.writeFileSync(part, bytes);
      beforeRename?.();
      fs.renameSync(part, destination);
    } catch (err) {
      fs.rmSync(part, { force: true });
      throw err;
    }
  };
  try {
    if (fs.existsSync(audioDir)) fs.cpSync(audioDir, stagedAudioDir, { recursive: true });
    const manifestPath = path.join(audioDir, 'manifest.json');
    const previousManifestBytes = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath) : null;
    const previousManifest = previousManifestBytes ? JSON.parse(previousManifestBytes) : null;
    log(`rendering ${transitionClips.length} clip(s) needed by the previous and the new bank`);
    const rendered = await render({ clips: transitionClips, voices, audioDir: stagedAudioDir, synthesizer, encode, modelPath, log });
    const failed = rendered.failed ?? [];
    if (failed.length) throw new SpellingRenderError(failed);
    const transitionManifest = JSON.parse(fs.readFileSync(path.join(stagedAudioDir, 'manifest.json'), 'utf8'));
    const unionManifest = unionAudioManifests(previousManifest, transitionManifest);

    for (const relativePath of Object.keys(transitionManifest.files)) {
      const source = path.join(stagedAudioDir, relativePath);
      const destination = path.join(audioDir, relativePath);
      if (!fs.existsSync(destination)) publishFile(source, destination);
    }

    const unionBytes = `${JSON.stringify(unionManifest, null, 1)}\n`;
    let unionPublished = false;
    let committed = false;
    let revision;
    let trimmed;
    try {
      publishBytes(unionBytes, manifestPath, hooks.beforeManifestRename);
      unionPublished = true;

      trimmed = !sameFiles(transitionClips, finalClips);
      if (trimmed) {
        log(`trimming the staged manifest to ${finalClips.length} clip(s)`);
        const final = await render({ clips: finalClips, voices, audioDir: stagedAudioDir, synthesizer, encode, modelPath, log });
        const finalFailed = final.failed ?? [];
        if (finalFailed.length) throw new SpellingRenderError(finalFailed);
      }

      revision = applyBankPlan(db, plan, { now, hooks });
      committed = true;
    } catch (err) {
      if (!committed && unionPublished) {
        if (previousManifestBytes) publishBytes(previousManifestBytes, manifestPath);
        else fs.rmSync(manifestPath, { force: true });
      }
      throw err;
    }

    try {
      hooks.afterCommit?.({ plan, revision });
      publishFile(path.join(stagedAudioDir, 'render-measures.json'), path.join(audioDir, 'render-measures.json'));
      publishFile(path.join(stagedAudioDir, 'manifest.json'), manifestPath);
    } catch (err) {
      err.published = true;
      throw err;
    }
    return { ok: true, dryRun: false, summary, revision, currentRevision: plan.currentRevision, rendered: rendered.rendered, trimmed, clips: finalClips.length };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}
