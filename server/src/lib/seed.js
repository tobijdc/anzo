// Seed accounts (publication readiness): config/seed.local.json — this installation's own accounts, gitignored —
// or else config/seed.example.json (committed: generic accounts kid1, kid2, admin). ANZO_SEED_FILE names another file (the
// tests and the e2e server use the example, whatever this machine has). Seeding only adds accounts that do not exist (an
// empty database at startup, or npm run seed); it never changes the live accounts.
// Besides the profile fields, a seed account may carry `spellingCategories` (a list of exact CSV category labels, or
// null/omitted for unrestricted) and `showClue` (boolean, default true); both are validated here and written to the
// account row when the schema has the columns (migrations 030 and 032).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const SEED_EXAMPLE = path.join(ROOT, 'config/seed.example.json');
export const SEED_LOCAL = path.join(ROOT, 'config/seed.local.json');

const USERNAME = /^[a-z0-9_-]{2,24}$/;
/** The same bounds as the admin spelling selection (lib/users.js): at most 128 labels, at most 16 KiB of JSON. */
export const SPELLING_SCOPE_MAX = 128;
export const SPELLING_SCOPE_BYTES = 16 * 1024;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A spelling category list's validation message (null = valid): null, or distinct non-empty exact labels within bounds. */
function spellingCategoriesError(value) {
  if (value === null) return null;
  if (!Array.isArray(value)) return 'must be a list of category labels or null';
  if (value.length > SPELLING_SCOPE_MAX) return `may list at most ${SPELLING_SCOPE_MAX} categories`;
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '') return 'entries must be non-empty strings';
    if (entry !== entry.trim()) return 'entries must not start or end with whitespace';
    if (LONE_SURROGATE.test(entry)) return 'entries must be valid Unicode text';
    if (seen.has(entry)) return `has "${entry}" twice`;
    seen.add(entry);
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > SPELLING_SCOPE_BYTES) {
    return `must be at most ${SPELLING_SCOPE_BYTES} bytes of JSON`;
  }
  return null;
}

/**
 * Form check of a seed account's optional spelling fields, accepting both the seed-file spelling (`spellingCategories`,
 * `showClue`) and the parsed row's columns (`spelling_categories`, `show_clue`). Returns a problem text or null. The
 * labels are not matched against the live bank: at seed time there may be no bank yet, and an admin's stored labels
 * may be unknown to it (the scope rule keeps them).
 */
export function seedSpellingProblem(account) {
  if (account?.spellingCategories !== undefined) {
    const problem = spellingCategoriesError(account.spellingCategories);
    if (problem) return `spellingCategories ${problem}`;
  }
  if (account?.showClue !== undefined && typeof account.showClue !== 'boolean') {
    return 'showClue must be true or false';
  }
  if (account?.spelling_categories !== undefined && account.spelling_categories !== null) {
    if (typeof account.spelling_categories !== 'string') return 'spelling_categories must be a JSON list or null';
    let parsed;
    try { parsed = JSON.parse(account.spelling_categories); } catch { return 'spelling_categories must be valid JSON'; }
    const problem = spellingCategoriesError(parsed);
    if (problem) return `spelling_categories ${problem}`;
  }
  if (account?.show_clue !== undefined && account.show_clue !== 0 && account.show_clue !== 1) {
    return 'show_clue must be 0 or 1';
  }
  return null;
}

/** The seed file's accounts as user rows ({ username, password, role, display_name, courses, … }); throws on a bad file. */
export function parseSeed(json, file = 'seed file') {
  const accounts = json?.accounts;
  if (!Array.isArray(accounts) || !accounts.length) throw new Error(`${file}: "accounts" must be a non-empty list`);
  const seen = new Set();
  return accounts.map((a, i) => {
    const where = `${file}: account ${i + 1}`;
    if (!USERNAME.test(a?.username ?? '')) throw new Error(`${where}: username must match ${USERNAME}`);
    if (seen.has(a.username)) throw new Error(`${where}: ${a.username} twice`);
    seen.add(a.username);
    if (!['child', 'admin'].includes(a.role)) throw new Error(`${where}: role must be child or admin`);
    if (typeof a.password !== 'string' || a.password.length < 4) throw new Error(`${where}: a password of at least 4 characters`);
    if (typeof a.displayName !== 'string' || !a.displayName.trim()) throw new Error(`${where}: displayName is required`);
    const courses = a.courses ?? [];
    if (!Array.isArray(courses)) throw new Error(`${where}: courses must be a list`);
    if (a.spellingCategories !== undefined) {
      const problem = spellingCategoriesError(a.spellingCategories);
      if (problem) throw new Error(`${where}: spellingCategories ${problem}`);
    }
    if (a.showClue !== undefined && typeof a.showClue !== 'boolean') throw new Error(`${where}: showClue must be true or false`);
    const spellingCategories = a.spellingCategories ?? null;
    const row = {
      username: a.username, password: a.password, role: a.role, display_name: a.displayName.trim(), courses,
      avatar: a.avatar ?? 'owl', avatar_bg: a.avatarBg ?? 'sky',
      ...(a.uiLang ? { ui_lang: a.uiLang } : {}), ...(a.nativeLang ? { native_lang: a.nativeLang } : {}),
      ...(a.audience ? { audience: a.audience } : {}),
      // an admin always changes a seeded password at the first login (the rule of the example file)
      must_change_password: a.role === 'admin' || a.mustChangePassword ? 1 : 0,
      ...(a.showOnLogin !== undefined ? { show_on_login: a.showOnLogin ? 1 : 0 } : {}),
      // migration 030: null = unrestricted; migration 032/033: showClue defaults to true like ROW_DEFAULTS
      spelling_categories: spellingCategories === null ? null : JSON.stringify(spellingCategories),
      show_clue: a.showClue === false ? 0 : 1,
    };
    return row;
  });
}

export function readSeedFile(file) {
  return parseSeed(JSON.parse(fs.readFileSync(file, 'utf8')), path.basename(file));
}

/** The file this installation seeds from: ANZO_SEED_FILE, else config/seed.local.json when it exists, else the example. */
export function seedFile(env = process.env) {
  if (env.ANZO_SEED_FILE) return path.resolve(env.ANZO_SEED_FILE);
  return fs.existsSync(SEED_LOCAL) ? SEED_LOCAL : SEED_EXAMPLE;
}

/**
 * The account rules of Admin → Users for every seed account (`checkSeedAccount`, as for `npm run seed -- --account`):
 * a typo in config/seed.local.json is refused with a message instead of a crash at the first start. One exception: a seeded
 * admin's first password may be short — it must be changed at the first login anyway. Returns the problems ([] = fine).
 */
export async function seedProblems(rows, manifest) {
  const { checkSeedAccount } = await import('./courses.js');
  const out = [];
  for (const r of rows) {
    const p = checkSeedAccount(manifest, r);
    if (p && !(r.role === 'admin' && /^password:/.test(p))) out.push(`${r.username}: ${p}`);
  }
  return out;
}

/** The generic accounts of config/seed.example.json (the unit tests' default). */
export const EXAMPLE_ACCOUNTS = readSeedFile(SEED_EXAMPLE);
