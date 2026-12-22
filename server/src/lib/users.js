// User accounts, stats and seeding. All functions take a better-sqlite3 handle.
import bcrypt from 'bcrypt';
import { amsterdamDate, DAILY_GOALS, effectiveStreak } from './gamification.js';
import { AVATAR_BGS, AVATAR_IDS } from './avatars.js';
import { AUDIENCES, NATIVE_LANGS, UI_LANGS } from './langs.js';
import { EXAMPLE_ACCOUNTS, SPELLING_SCOPE_MAX, SPELLING_SCOPE_BYTES } from './seed.js';

export { UI_LANGS, SPELLING_SCOPE_MAX, SPELLING_SCOPE_BYTES };

/** Settings → Theme (migration 021): the device's choice, or a fixed light or dark look. */
export const THEMES = ['system', 'light', 'dark'];
export const BCRYPT_COST = 10;

/** child = a learner (children and adult learners alike; users.audience says which wording they get); admin = whoever runs the installation. */
export const ROLES = ['child', 'admin'];
export const USERNAME_RE = /^[a-z0-9_-]{2,24}$/;
export const DISPLAY_NAME_MAX = 30;

/** courses: the tracks the account is enrolled in (the first is the active one): 'en', or { track, startPack }. */
// The generic seed accounts (config/seed.example.json: kid1, kid2, admin); the service seeds from seedFile() (lib/seed.js:
// config/seed.local.json when this installation has one).
export const SEED_USERS = EXAMPLE_ACCOUNTS;

export function minPasswordLength(role) {
  return role === 'admin' ? 8 : 4;
}

const COLUMNS = ['username', 'password_hash', 'role', 'display_name', 'avatar', 'avatar_bg', 'ui_lang', 'native_lang', 'audience',
  'must_change_password', 'show_on_login', 'can_self_reset', 'can_self_enroll', 'board_hidden'];
// Migration 030: the account's spelling selection, kept out of COLUMNS so the seed and pre-030 fixtures insert as before.
const SCOPE_COLUMNS = ['spelling_categories', 'spelling_focus_card_ids'];
const ROW_DEFAULTS = {
  ui_lang: 'nl', native_lang: 'nl', audience: 'child', avatar_bg: 'sky', must_change_password: 0, show_on_login: 0, can_self_reset: 0, can_self_enroll: 1,
  board_hidden: 0,
  // Migration 033: "Tipp immer anzeigen" is the default for new accounts (SQLite cannot change the column DEFAULT).
  show_clue: 1,
};

/** Whether the live schema has a users column (pre-030/pre-032 migration fixtures have fewer). */
function hasUserColumn(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = ?").get(name));
}

function insertUser(db, row) {
  const full = { ...ROW_DEFAULTS, ...row };
  return db.transaction(() => {
    // Optional columns (migrations 030/032) are only inserted when the database has them, so old fixtures keep working.
    const columns = [...COLUMNS];
    if (full.spelling_categories !== undefined && hasUserColumn(db, 'spelling_categories')) columns.push('spelling_categories');
    if (hasUserColumn(db, 'show_clue')) columns.push('show_clue');
    const info = db.prepare(`INSERT INTO users (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`)
      .run(Object.fromEntries(columns.map((c) => [c, full[c] ?? null])));
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT OR IGNORE INTO user_stats (user_id) VALUES (?)').run(id);
    return id;
  })();
}

/** Insert seed users that don't exist yet. Never touches existing accounts. Returns created usernames. */
export function seedUsers(db, users = SEED_USERS) {
  const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').pluck();
  const created = [];
  for (const u of users) {
    if (exists.get(u.username)) continue;
    const { password, courses = [], ...row } = u;
    db.transaction(() => {
      const id = insertUser(db, { ...row, password_hash: bcrypt.hashSync(password, BCRYPT_COST) });
      const list = courses.map((c) => (typeof c === 'string' ? { track: c, startPack: null } : { startPack: null, ...c }));
      // the app's clock (as enrol() does), not SQLite's: enrolments sort by this time
      const at = new Date().toISOString();
      for (const c of list) db.prepare('INSERT INTO user_courses (user_id, track, start_pack, enrolled_at) VALUES (?, ?, ?, ?)').run(id, c.track, c.startPack, at);
      if (list.length) db.prepare('UPDATE users SET active_track = ? WHERE id = ?').run(list[0].track, id);
    })();
    created.push(u.username);
  }
  return created;
}

export function countUsers(db) {
  return db.prepare('SELECT COUNT(*) FROM users').pluck().get();
}

export function countAdmins(db) {
  return db.prepare("SELECT COUNT(*) FROM users WHERE role = 'admin'").pluck().get();
}

export function findUserByUsername(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(String(username ?? ''));
}

export function findUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

/**
 * The account's spelling selection as stored (migration 030): both lists, or null where that dimension is unrestricted.
 * A hand-edited row can hold a CHECK-legal array of anything (the CHECK constrains only the outer array), so only the
 * entries this code can compare are kept; a non-null list stays a list, never a silent widening to unrestricted.
 */
export function spellingScopeOf(u) {
  return {
    categories: scopeEntries(u.spelling_categories, (entry) => typeof entry === 'string'),
    focusCardIds: scopeEntries(u.spelling_focus_card_ids, (entry) => typeof entry === 'string' && SPELLING_CARD_ID_RE.test(entry)),
  };
}

function scopeEntries(raw, accept) {
  if (raw === null || raw === undefined) return null;
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed.filter(accept) : [];
}

/**
 * The account's own spelling package selection (migration 034) as stored: null lifts it, else the list of string keys.
 * A hand-edited CHECK-legal array can still hold non-strings; those entries are dropped and the list stays a list
 * (never a silent widening to unrestricted), exactly like the admin scope lists above.
 */
export function spellingPracticePackIdsOf(u) {
  return scopeEntries(u?.spelling_practice_pack_ids, (entry) => typeof entry === 'string');
}

export function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    displayName: u.display_name,
    // The course stored as active; routes with the content at hand report the effective one (courses.js activeTrack).
    activeTrack: u.active_track ?? null,
    avatar: u.avatar,
    avatarBg: u.avatar_bg,
    uiLang: u.ui_lang,
    nativeLang: u.native_lang,
    audience: u.audience ?? 'child',
    mustChangePassword: Boolean(u.must_change_password),
    showOnLogin: Boolean(u.show_on_login),
    canSelfReset: Boolean(u.can_self_reset),
    canSelfEnroll: u.can_self_enroll === undefined ? true : Boolean(u.can_self_enroll),
    dailyGoal: u.daily_goal ?? null,
    soundEffects: u.sound_effects === undefined ? true : Boolean(u.sound_effects),
    autoplay: u.autoplay === undefined ? true : Boolean(u.autoplay),
    showClue: u.show_clue === undefined ? true : Boolean(u.show_clue),
    theme: THEMES.includes(u.theme) ? u.theme : 'system',
    // the family board (migration 013): the account's own switch, and the admin's hide
    showOnBoard: u.show_on_board === undefined ? true : Boolean(u.show_on_board),
    boardHidden: Boolean(u.board_hidden),
  };
}

export function getStats(db, userId, today = amsterdamDate()) {
  const row = db.prepare('SELECT * FROM user_stats WHERE user_id = ?').get(userId) || {
    xp: 0, streak_current: 0, streak_best: 0, last_active_date: null,
  };
  return {
    xp: row.xp,
    streak: effectiveStreak(row, today),
    streakBest: row.streak_best,
    lastActiveDate: row.last_active_date,
    activeToday: row.last_active_date === today,
  };
}

/** mustChange: true when an admin sets the password (forces a change), false on self-service change. */
export function setPasswordHash(db, userId, hash, { mustChange }) {
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?').run(hash, mustChange ? 1 : 0, userId);
}

/**
 * Log a user out everywhere (after a password change or reset), except the session `keepSid` (the one making the change).
 */
export function deleteSessions(db, userId, keepSid = null) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()) return 0;
  return db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ? AND sid IS NOT ?").run(userId, keepSid).changes;
}

/** Login grid: accounts marked "shown on the login screen", by display name. uiLang sets the login screen's language on tap. */
export function listLoginProfiles(db) {
  return db
    .prepare('SELECT username, display_name, avatar, avatar_bg, ui_lang FROM users WHERE show_on_login = 1 ORDER BY display_name COLLATE NOCASE, username')
    .all()
    .map((u) => ({ username: u.username, displayName: u.display_name, avatar: u.avatar, avatarBg: u.avatar_bg, uiLang: u.ui_lang }));
}

export function listUsersWithStats(db) {
  const today = amsterdamDate();
  return db
    .prepare(`SELECT u.*, (SELECT COUNT(*) FROM lesson_progress lp WHERE lp.user_id = u.id) AS lessons_done
              FROM users u ORDER BY u.role DESC, u.display_name COLLATE NOCASE, u.username`)
    .all()
    .map((u) => ({
      ...publicUser(u),
      lessonsDone: u.lessons_done,
      stats: getStats(db, u.id, today),
      courses: db.prepare('SELECT track, hidden FROM user_courses WHERE user_id = ? ORDER BY enrolled_at, track').all(u.id)
        .map((c) => ({ track: c.track, hidden: Boolean(c.hidden) })),
    }));
}

// ---------------------------------------------------------------------------------------------
// Validation shared by create / edit (admin) and preferences (self). Mirrored in client/src/lib/userRules.js.

/** A focus entry is a stable card id (`spellingCardId({ locale, word })`), never a revision row id. */
export const SPELLING_CARD_ID_RE = /^[0-9a-f]{16}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * One selected category list: null (no restriction) or a bounded list of distinct, non-empty, already-trimmed, well-formed
 * labels, compared byte for byte. Returns { value } or { error: 'invalid' }.
 */
function categoryList(value) {
  if (value === null) return { value: null };
  if (!Array.isArray(value) || value.length > SPELLING_SCOPE_MAX) return { error: 'invalid' };
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '' || entry !== entry.trim()) return { error: 'invalid' };
    if (LONE_SURROGATE.test(entry) || seen.has(entry)) return { error: 'invalid' };
    seen.add(entry);
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > SPELLING_SCOPE_BYTES) return { error: 'invalid' };
  return { value };
}

/**
 * One focus list: null (no restriction) or a bounded list of distinct stable card ids. The id says which word, not which
 * revision of it, so a corrected word is a new id and a new example sentence is not. Returns { value } or { error }.
 */
function focusList(value) {
  if (value === null) return { value: null };
  if (!Array.isArray(value) || value.length > SPELLING_SCOPE_MAX) return { error: 'invalid' };
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' || !SPELLING_CARD_ID_RE.test(entry) || seen.has(entry)) return { error: 'invalid' };
    seen.add(entry);
  }
  return { value };
}

/** Whether the live bank still has a card in this category: a newly added selection must exist, a retained one need not. */
function liveCategory(db, category) {
  return Boolean(db.prepare('SELECT 1 FROM spelling_cards WHERE archived = 0 AND category = ? LIMIT 1').get(category));
}

/** Whether this focus id is live (an archived revision of the same word does not count): the same retained rule applies. */
function liveFocusCard(db, cardId) {
  return Boolean(db.prepare('SELECT 1 FROM spelling_cards WHERE archived = 0 AND card_id = ? LIMIT 1').get(cardId));
}

/**
 * The optional spellingScope of an admin write: null clears both dimensions, and an object replaces each list it names
 * (omitted dimensions keep their stored value; a create defaults them to null). Only added values have to be live; one
 * that went stale stays selected, so an import can change eligibility but never a learner's saved choice. The two lists
 * intersect when a round is selected: a focused word outside the chosen categories is still not offered. Every invalid
 * dimension is reported, and nothing is written then. Returns { values } (user columns) or { errors } keyed as the API
 * reports them.
 */
function spellingScopeValues(db, input, existing) {
  if (input === null) return { values: { spelling_categories: null, spelling_focus_card_ids: null } };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { errors: { spellingScope: 'invalid' } };
  const keys = Object.keys(input);
  if (!keys.length || keys.some((key) => key !== 'categories' && key !== 'focusCardIds')) return { errors: { spellingScope: 'invalid' } };
  const stored = existing ? spellingScopeOf(existing) : { categories: null, focusCardIds: null };
  const values = {};
  const errors = {};

  if (Object.hasOwn(input, 'categories')) {
    const categories = categoryList(input.categories);
    if (categories.error) errors['spellingScope.categories'] = 'invalid';
    else {
      const retained = new Set(stored.categories ?? []);
      if (categories.value !== null && categories.value.some((category) => !retained.has(category) && !liveCategory(db, category))) {
        errors['spellingScope.categories'] = 'unavailable';
      } else {
        values.spelling_categories = categories.value === null ? null : JSON.stringify(categories.value);
      }
    }
  }

  if (Object.hasOwn(input, 'focusCardIds')) {
    const focus = focusList(input.focusCardIds);
    if (focus.error) errors['spellingScope.focusCardIds'] = 'invalid';
    else {
      const retained = new Set(stored.focusCardIds ?? []);
      if (focus.value !== null && focus.value.some((cardId) => !retained.has(cardId) && !liveFocusCard(db, cardId))) {
        errors['spellingScope.focusCardIds'] = 'unavailable';
      } else {
        values.spelling_focus_card_ids = focus.value === null ? null : JSON.stringify(focus.value);
      }
    }
  }

  return Object.keys(errors).length ? { errors } : { values };
}

/**
 * Validate an admin create/edit payload (camelCase, as the API receives it).
 * `existing` is the stored row when editing (username and unspecified fields come from it). Courses are not part of the
 * account row: Admin → Users sets them per course (courses.js); a new learner's first course comes with the create call.
 * Returns { values } (a users row fragment) or { errors: { field: code }, min? }.
 */
export function validateUserInput(db, input, existing = null) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = {};
  const has = (k) => src[k] !== undefined;
  const values = {};

  if (!existing) {
    const username = typeof src.username === 'string' ? src.username.trim().toLowerCase() : '';
    if (!USERNAME_RE.test(username)) errors.username = 'invalid';
    else if (findUserByUsername(db, username)) errors.username = 'taken';
    values.username = username;
  } else if (has('username') && String(src.username).trim().toLowerCase() !== existing.username.toLowerCase()) {
    errors.username = 'immutable';
  }

  const role = has('role') ? src.role : existing?.role;
  if (!ROLES.includes(role)) errors.role = 'invalid';
  values.role = role;

  if (has('displayName') || !existing) {
    const name = typeof src.displayName === 'string' ? src.displayName.trim() : '';
    if (!name || name.length > DISPLAY_NAME_MAX) errors.displayName = 'invalid';
    values.display_name = name;
  }

  // The language the meanings are shown in. Changing it keeps all progress; it changes which courses are offered.
  if (has('nativeLang') || !existing) {
    const lang = src.nativeLang ?? 'nl';
    if (!NATIVE_LANGS.includes(lang)) errors.nativeLang = 'invalid';
    values.native_lang = lang;
  }
  if (has('audience') || !existing) {
    const audience = src.audience ?? (role === 'admin' ? 'adult' : 'child');
    if (!AUDIENCES.includes(audience)) errors.audience = 'invalid';
    values.audience = audience;
  }

  if (has('uiLang') || !existing) {
    const lang = src.uiLang ?? 'nl';
    if (!UI_LANGS.includes(lang)) errors.uiLang = 'invalid';
    values.ui_lang = lang;
  }
  if (has('avatar') || !existing) {
    if (!AVATAR_IDS.includes(src.avatar)) errors.avatar = 'invalid';
    values.avatar = src.avatar;
  }
  if (has('avatarBg') || !existing) {
    if (!AVATAR_BGS.includes(src.avatarBg)) errors.avatarBg = 'invalid';
    values.avatar_bg = src.avatarBg;
  }

  const flag = (key, column, fallback) => {
    if (has(key)) {
      if (typeof src[key] !== 'boolean') errors[key] = 'invalid';
      values[column] = src[key] ? 1 : 0;
    } else if (!existing) values[column] = fallback ? 1 : 0;
  };
  flag('mustChangePassword', 'must_change_password', role === 'admin');
  flag('showOnLogin', 'show_on_login', role === 'child');
  flag('canSelfReset', 'can_self_reset', false);
  flag('canSelfEnroll', 'can_self_enroll', true);
  flag('boardHidden', 'board_hidden', false);

  // The spelling selection (migration 030): omitted keeps both dimensions as they are, null clears both.
  if (has('spellingScope')) {
    const scope = spellingScopeValues(db, src.spellingScope, existing);
    if (scope.errors) Object.assign(errors, scope.errors);
    else Object.assign(values, scope.values);
  }

  // The admin's explicit reset of the learner's own package choice (migration 034): only true, and only on an edit.
  // It clears that column alone; spellingScope: null never touches it, and a create cannot reset what does not exist.
  if (has('resetSpellingChoice')) {
    if (!existing || src.resetSpellingChoice !== true) errors.resetSpellingChoice = 'invalid';
    else values.spelling_practice_pack_ids = null;
  }

  let min;
  if (!existing || has('password')) {
    min = minPasswordLength(role);
    if (typeof src.password !== 'string' || src.password.length < min) errors.password = 'too_short';
    values.password = src.password;
  }

  if (Object.keys(errors).length) return { errors, ...(errors.password ? { min } : {}) };
  return { values };
}

/** Create a user from validated values (validateUserInput). Returns the new row. */
export function createUser(db, values) {
  const { password, ...rest } = values;
  const scope = Object.fromEntries(SCOPE_COLUMNS.filter((column) => rest[column] !== undefined).map((column) => [column, rest[column]]));
  for (const column of SCOPE_COLUMNS) delete rest[column];
  return db.transaction(() => {
    const id = insertUser(db, { ...rest, password_hash: bcrypt.hashSync(password, BCRYPT_COST) });
    const columns = Object.keys(scope);
    if (columns.length) {
      db.prepare(`UPDATE users SET ${columns.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...scope, id });
    }
    return findUserById(db, id);
  })();
}

/** Apply validated edit values. Promotion to admin forces a password change (child passwords may be short). */
export function updateUser(db, existing, values) {
  const { password, username, ...row } = values;
  if (row.role === 'admin' && existing.role !== 'admin' && row.must_change_password === undefined) row.must_change_password = 1;
  if (password !== undefined) {
    row.password_hash = bcrypt.hashSync(password, BCRYPT_COST);
    if (row.must_change_password === undefined) row.must_change_password = 1;
  }
  const cols = Object.keys(row).filter((c) => row[c] !== undefined);
  if (cols.length) {
    db.prepare(`UPDATE users SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...row, id: existing.id });
  }
  return findUserById(db, existing.id);
}

/** Self-service settings: interface language, avatar, daily goal, sound effects, autoplay, the spelling hint, the family board, the theme. Returns { values } or { errors }. */
export function validatePreferences(input) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = {};
  const values = {};
  if (src.uiLang !== undefined) {
    if (!UI_LANGS.includes(src.uiLang)) errors.uiLang = 'invalid';
    values.ui_lang = src.uiLang;
  }
  if (src.avatar !== undefined) {
    if (!AVATAR_IDS.includes(src.avatar)) errors.avatar = 'invalid';
    values.avatar = src.avatar;
  }
  if (src.avatarBg !== undefined) {
    if (!AVATAR_BGS.includes(src.avatarBg)) errors.avatarBg = 'invalid';
    values.avatar_bg = src.avatarBg;
  }
  if (src.dailyGoal !== undefined) {
    if (!DAILY_GOALS.includes(src.dailyGoal)) errors.dailyGoal = 'invalid';
    values.daily_goal = src.dailyGoal;
  }
  if (src.soundEffects !== undefined) {
    if (typeof src.soundEffects !== 'boolean') errors.soundEffects = 'invalid';
    values.sound_effects = src.soundEffects ? 1 : 0;
  }
  if (src.autoplay !== undefined) {
    if (typeof src.autoplay !== 'boolean') errors.autoplay = 'invalid';
    values.autoplay = src.autoplay ? 1 : 0;
  }
  if (src.showClue !== undefined) {
    if (typeof src.showClue !== 'boolean') errors.showClue = 'invalid';
    values.show_clue = src.showClue ? 1 : 0;
  }
  if (src.showOnBoard !== undefined) {
    if (typeof src.showOnBoard !== 'boolean') errors.showOnBoard = 'invalid';
    values.show_on_board = src.showOnBoard ? 1 : 0;
  }
  if (src.theme !== undefined) {
    if (!THEMES.includes(src.theme)) errors.theme = 'invalid';
    values.theme = src.theme;
  }
  if (!Object.keys(values).length && !Object.keys(errors).length) errors.body = 'empty';
  return Object.keys(errors).length ? { errors } : { values };
}

export function setPreferences(db, userId, values) {
  const cols = Object.keys(values);
  db.prepare(`UPDATE users SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...values, id: userId });
  return findUserById(db, userId);
}

/** Every table that holds rows of a user, with the column naming the user. The delete and the orphan test use it. */
export const USER_TABLES = [
  ['user_stats', 'user_id'],
  ['lesson_progress', 'user_id'],
  ['lesson_completions', 'user_id'],
  ['attempts', 'user_id'],
  ['item_strength', 'user_id'],
  ['practice_sessions', 'user_id'],
  ['user_badges', 'user_id'],
  ['daily_goal_days', 'user_id'],
  ['content_reports', 'user_id'],
  ['child_messages', 'user_id'],
  ['user_courses', 'user_id'],
  ['listen_checks', 'user_id'],
  ['audio_sample_votes', 'user_id'],
  ['spelling_progress', 'user_id'],
  ['spelling_runs', 'user_id'],
  ['spelling_attempts', 'user_id'],
];

/** Delete a user and all their rows (USER_TABLES and login sessions) in one transaction. */
export function deleteUser(db, userId) {
  const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
  db.transaction(() => {
    for (const [table, column] of USER_TABLES) db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(userId);
    if (hasSessions) db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  })();
}
