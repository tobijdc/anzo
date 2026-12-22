// The fixed spelling-package catalog (B1/B2): six opaque keys, fixed i18n title keys and the exact CSV labels each
// package contains. The keys are public and guessable on purpose: they carry no authority, only the server-side
// intersection of live cards, admin categories, admin focus and the account's own selection decides what is practised.
// The catalog is code-owned; an optional local override may only change labels and order of these six known keys.
// A defective override (unknown key, wrong types, duplicate or overlapping labels, duplicate order) is an error, never
// a silent fallback to the defaults: the routes report 503 packs_unavailable until the file is fixed or removed.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const SPELLING_LEVELS_LOCAL = path.join(ROOT, 'config/spelling-levels.local.json');
export const SPELLING_PACK_TITLE_PREFIX = 'spelling.pack.';
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export class PackCatalogError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PackCatalogError';
  }
}

/** The built-in catalog: six disjoint packages, one per grade label, in display order 1..6. */
const DEFAULT_PACKS = [
  { key: 'p7m', labels: ['Klasse 1'], order: 1 },
  { key: 'p2v', labels: ['Klasse 2'], order: 2 },
  { key: 'k4q', labels: ['Klasse 3'], order: 3 },
  { key: 'r9x', labels: ['Klasse 4'], order: 4 },
  { key: 'm3t', labels: ['Klasse 5'], order: 5 },
  { key: 'v8n', labels: ['Klasse 6'], order: 6 },
].map((pack) => Object.freeze({
  ...pack,
  titleKey: `${SPELLING_PACK_TITLE_PREFIX}${pack.key}`,
  labels: Object.freeze([...pack.labels]),
}));

export const PACK_KEYS = DEFAULT_PACKS.map((pack) => pack.key);

/** A fresh copy of the built-in catalog, in display order. */
export function defaultCatalog() {
  return DEFAULT_PACKS.map((pack) => ({ key: pack.key, titleKey: pack.titleKey, labels: [...pack.labels], order: pack.order }));
}

/** The file to read: config/spelling-levels.local.json, or ANZO_SPELLING_LEVELS_FILE (like lib/seed.js). */
export function spellingLevelsFile(env = process.env) {
  if (env.ANZO_SPELLING_LEVELS_FILE) return path.resolve(env.ANZO_SPELLING_LEVELS_FILE);
  return SPELLING_LEVELS_LOCAL;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validLabel(label) {
  return typeof label === 'string' && label !== '' && label === label.trim() && !LONE_SURROGATE.test(label);
}

function validateCatalog(packs, source = 'spelling levels') {
  const labelsSeen = new Set();
  const ordersSeen = new Set();
  for (const pack of packs) {
    if (!Array.isArray(pack.labels) || pack.labels.length === 0) {
      throw new PackCatalogError(`${source}: ${pack.key}: labels must be a non-empty list`);
    }
    const own = new Set();
    for (const label of pack.labels) {
      if (!validLabel(label) || own.has(label)) {
        throw new PackCatalogError(`${source}: ${pack.key}: invalid or duplicate label`);
      }
      if (labelsSeen.has(label)) throw new PackCatalogError(`${source}: label assigned to more than one package`);
      own.add(label);
      labelsSeen.add(label);
    }
    if (!Number.isInteger(pack.order) || pack.order < 1 || ordersSeen.has(pack.order)) {
      throw new PackCatalogError(`${source}: ${pack.key}: order must be a positive unique integer`);
    }
    ordersSeen.add(pack.order);
  }
  return [...packs].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    .map((pack) => ({ key: pack.key, titleKey: pack.titleKey, labels: [...pack.labels], order: pack.order }));
}

/**
 * Parse and validate the optional override JSON. Only known keys and only their `labels` / `order` may be given; each
 * named key replaces the named field and keeps the rest of its built-in definition. Throws PackCatalogError on any
 * defect instead of falling back silently.
 */
export function parseSpellingLevels(json, source = 'spelling levels') {
  if (!isPlainObject(json)) throw new PackCatalogError(`${source}: the catalog override must be an object`);
  const byKey = new Map(defaultCatalog().map((pack) => [pack.key, pack]));
  for (const [key, entry] of Object.entries(json)) {
    const pack = byKey.get(key);
    if (!pack) throw new PackCatalogError(`${source}: unknown package key`);
    if (!isPlainObject(entry)) throw new PackCatalogError(`${source}: ${key}: entry must be an object`);
    if (Object.keys(entry).some((field) => field !== 'labels' && field !== 'order')) {
      throw new PackCatalogError(`${source}: ${key}: only labels and order may be overridden`);
    }
    if (Object.hasOwn(entry, 'labels')) {
      if (!Array.isArray(entry.labels) || entry.labels.length === 0) {
        throw new PackCatalogError(`${source}: ${key}: labels must be a non-empty list`);
      }
      pack.labels = [...entry.labels];
    }
    if (Object.hasOwn(entry, 'order')) {
      if (!Number.isInteger(entry.order) || entry.order < 1) {
        throw new PackCatalogError(`${source}: ${key}: order must be a positive integer`);
      }
      pack.order = entry.order;
    }
  }
  return validateCatalog([...byKey.values()], source);
}

/** Load the catalog: the built-in defaults when the local file does not exist, else the validated override. */
export function readSpellingCatalog(file = spellingLevelsFile()) {
  if (!fs.existsSync(file)) return defaultCatalog();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new PackCatalogError('the spelling level configuration cannot be read');
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new PackCatalogError('the spelling level configuration is not valid JSON');
  }
  return parseSpellingLevels(json, path.basename(file));
}

/** Stable digest of the effective catalog content (labels/order/title keys), independent of JSON key order. */
export function catalogDigest(catalog) {
  const rows = [...catalog].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    .map((pack) => [pack.key, pack.titleKey, pack.order, [...pack.labels].sort()]);
  return createHash('sha256').update(JSON.stringify(['anzo-spelling-catalog-v1', rows])).digest('hex');
}

/** The exact labels of the known package keys in this catalog (unknown keys contribute nothing). */
export function labelsOfKeys(catalog, keys) {
  const labels = new Set();
  const byKey = new Map(catalog.map((pack) => [pack.key, pack]));
  for (const key of keys ?? []) {
    for (const label of byKey.get(key)?.labels ?? []) labels.add(label);
  }
  return [...labels];
}

/** The bound JSON text for the account's practice filter; never null unless the caller asks for no choice. */
export function practiceCategoriesOf(catalog, keys) {
  return JSON.stringify(labelsOfKeys(catalog, keys));
}

/**
 * An opaque, account-bound selection token: HMAC over account id, stored admin lists, stored practice list, the current
 * bank revision and the catalog digest. It is keyed with the server's session secret (no new environment variable), never
 * exposes the raw bank revision and never changes on progress alone. Callers pass the raw stored strings so NULL and
 * '[]' stay distinct.
 */
export function selectionVersion({ secret, userId, categories, focusCardIds, practicePackIds, bankRevision, catalogDigest: digest }) {
  const payload = JSON.stringify([
    'anzo-spelling-packs-v1',
    userId,
    categories ?? null,
    focusCardIds ?? null,
    practicePackIds ?? null,
    bankRevision ?? null,
    digest ?? null,
  ]);
  return createHmac('sha256', String(secret ?? '')).update(payload).digest('hex');
}
