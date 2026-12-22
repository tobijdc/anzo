# Data model

Part of the developer docs (`CONTRIBUTING.md` → *Developer docs*). Tables by migration, XP / streak / strength rules, reset and delete semantics, practice, daily goal, badges.

```
users           id, username UNIQUE NOCASE, password_hash (bcrypt 10), role child|admin,
                display_name, track en|fr|NULL (dropped by 008: user_courses), avatar, created_at,
                must_change_password 0|1 (002: seed admin + any admin-reset; cleared by self-service change;
                enforced for admins only — children are never blocked)
user_stats      user_id PK, xp, streak_current, streak_best, last_active_date ('YYYY-MM-DD' Amsterdam)
lesson_progress (user_id, lesson_id) PK, status 'done', best_score, times_completed, first/last_completed_at
attempts        id, user_id, lesson_id, exercise_id, item_ids JSON, correct 0|1, given_answer JSON, created_at
item_strength   (user_id, item_id) PK, strength 0..5, last_seen_at, next_review_at
schema_migrations version PK, applied_at
sessions        (better-sqlite3-session-store) sid, sess, expire
```

Rules: XP +10 first-try correct, +5 correct after retry, +20 lesson bonus (practice: +5 / +2 / +10). Score = first-try %.
Streak: one lesson or practice session per Amsterdam calendar day; missing a day resets. Item strength: +1 correct
(max 5), −1 wrong (min 0), **at most once per item and run** (a lesson run or a practice session): the item's first correct
answer in the run raises it, its first wrong answer lowers it, later answers in the run only update `last_seen_at`
(older rows, stored before this rule, were not rewritten). `next_review_at` = now + [0,1,3,7,14,30][strength] days; updated
for the exercise's `items` plus its `sentenceId`. A lesson run is keyed by the client's `startedAt` of that run, sent with
every attempt and stored in `attempts.run` (009); practice attempts use `practice_session_id`; an attempt without a run
(an old client) counts on its own.

003 (`003_users_settings.sql`) adds to `users`: `ui_lang 'nl'|'en'` (default nl), `native_lang` (CHECK `'nl'`,
reserved, not editable), `avatar_bg` (colour name), `show_on_login 0|1`, `can_self_reset 0|1`; maps the old
avatars `kid1`→`cat/sky`, `kid2`→`rabbit/peach`, others→`owl/lilac`; sets `admin.ui_lang='en'`; and creates

```
lesson_completions  id, user_id, lesson_id (NULL = XP total from before 003), score, xp, completed_at
```

`user_stats.xp` is the running total of `lesson_completions.xp` (each completion inserts a row).
`users.avatar` is an avatar id (`server/src/lib/avatars.js`: fox owl cat dog bear rabbit panda frog penguin
lion mouse koala pig hedgehog robot dino), `avatar_bg` one of sky mint sun peach lilac rose sand teal
(`--avatar-<name>` in `tokens.css`). Usernames: `^[a-z0-9_-]{2,24}$`, unique case-insensitively, never changed.

**Reset semantics** (`resetProgress`, used by admin and self-service alike): scope `{track}` (a whole course: every
available pack of that track) or `{packId}` (one level); the learner may reset only courses they see, the admin any course
the user is enrolled in (hidden too); deletes that scope's `lesson_progress`, `attempts`, `lesson_completions`
(by lesson id), `item_strength` (vocabulary + sentence ids of those packs) and every `practice_sessions` row that
practised an exercise of the scope (with its attempts; a session's XP is not split per exercise); then
`xp = Σ completions + Σ practice`; the **streak, goal days and badges are never touched** (they count days and achievements); other
levels, the other courses and other users are untouched. Logged as
`msg: "progress reset"` with `by, user, scope, xpBefore, xpAfter, deleted`.

**Delete user** (`deleteUser`): one transaction over `USER_TABLES` + `sessions` (by `json_extract(sess,'$.userId')`)
+ `users`. The unit test finds every table with a `user_id` column from the schema, so a new table must be added to
`USER_TABLES` (`server/src/lib/users.js`). The server refuses to delete or demote the last admin and refuses self-deletion.

004 (`004_start_pack.sql`) added `users.start_pack` (the start level); since 007 it is per course (`user_courses.start_pack`).

005 (`005_practice_gamification.sql`):

```
practice_sessions  id, user_id, track, mode due|mistakes, exercise_ids JSON (play order), exercises, started_at,
                   finished_at NULL (= unfinished, xp 0), first_try_correct, xp
attempts           + practice_session_id NULL, first_try 0|1|NULL (backfilled: first attempt of the exercise after the
                   lesson's previous completion)
lesson_completions + started_at NULL (completed_at minus the clamped duration; NULL = unknown, before 005)
users              + daily_goal NULL|20|50|100 (NULL = not chosen: the app asks, 20 applies), sound_effects 0|1 (default 1)
user_badges        (user_id, badge_id) PK, earned_at, silent (1 = backfilled, never announced)
daily_goal_days    (user_id, day) PK, goal, xp, reached_at, spelling_only  — claimed goal days (Amsterdam); current writes create a row only when reached, while an older unreached row can be claimed after lowering the goal
```

`user_stats.xp` = Σ `lesson_completions.xp` + Σ `practice_sessions.xp` (`XP_TOTAL_SQL` in `progress.js`); spelling points are separate and only contribute to the daily goal.

**Practice** (`server/src/practice/`, on the active course: the functions read `user.active_track`, which the routes fill
with the effective active course via `withActiveTrack`): targets = items of the active course with `next_review_at <= now`, weakest first
(then longest overdue), plus items answered wrong in the last 7 days. Candidates = playable exercises of lessons the
child completed. An exercise qualifies when its items (+ `sentenceId`/`listen`) include a target; its kind should fit the
item's strength: 0–1 recognise (`multiple_choice`, `listen_choose`, `match_pairs`), 2–3 assemble (bank `fill_blank`,
`build_sentence`), 4–5 produce (typed `fill_blank`, `listen_type`); without one, the nearest kind. 12 at most, no exercise
twice, ≤ 2 per primary item (`items[0]`); fewer than 6 qualifying → top up from the most recently completed lessons;
order recognise → assemble → produce. "My mistakes": exercises with a wrong **first-try** answer in the last 14 days and no
first-try right answer since (a retry inside the same lesson is always right in the end, so it does not clear a mistake).
Attempts whose stored `item_ids` differ from the exercise's current items (an older version of the exercise) are ignored by
mistakes and by accuracy statistics (`isCurrentAttempt`). The Home button shows due **vocabulary** items. XP: +5 first try,
+2 after retry, +10 completion; the streak counts it like a lesson; `item_strength` changes as in lessons; no
`lesson_progress` row. Seed: user id + number of sessions (deterministic per session).

**Daily goal**: today's XP = lessons + practice + awarded spelling words of the Amsterdam day (`activity.js`, DST-safe:
grouped in JS). Only a day that reaches its goal gets a `daily_goal_days` row, carrying the target it reached, and
`reachedNow: true` is returned once that day (the done screen celebrates). A day practised below its goal has no row —
its spelling round already records the practice day — so lowering the goal later lets that day's points count. A stored
row whose own target was never reached is not a receipt: a later lower goal can still claim that day, while a reached
row keeps its goal and `reached_at`. Like the
streak, goal days are never removed by a reset.

**Badges** (`server/src/lib/badges.js`, ids stable): `first-lesson first-practice lessons-10/50/100` (distinct lessons done)
`streak-3/7/30/100` (best streak) `perfect-lesson` (a completion at 100 %) `unit-complete` (one badge; the profile counts
units) `level-<pack id>` (every lesson of a pack) `words-50/250/500/1000` (vocabulary with strength ≥ 3; sentences don't
count) `goal-week` (7 consecutive goal days) `bug-hunter` (a 🚩 report fixed by a correction; awarded when the fix is applied).
Evaluated from stored history after every completion (`awardBadges`,
`INSERT OR IGNORE`); earned badges are never taken away, not by a reset either. Backfill = the same evaluation, `silent = 1`.

Seed (idempotent; at startup when `users` is empty, and `npm run seed`; `server/src/lib/seed.js`): the accounts of
`config/seed.local.json` (this installation's own, gitignored), else `config/seed.example.json` (committed, generic: `kid1/kid1`
"Sam" (en, cat/sky) and `kid2/kid2` "Alex" (fr, rabbit/peach) on the login grid, `admin/admin` (ui_lang en, owl/lilac, not on
the grid)); `ANZO_SEED_FILE` names another file (the unit tests and the e2e server use the example). A seeded admin must
always change the password at the first login. Password minimum: 4 (child), 8 (admin).
Item strength is also updated for a listening exercise's `listen` id.

006 (`006_corrections_reports.sql`):

```
attempts            + legacy 0|1 (an earlier version of the exercise: other items now, or hidden; set by markLegacyAttempts)
content_corrections id, kind edit|hide|undo, author (username), track, pack_id, unit_id, target_kind vocabulary|sentence|exercise,
                    target_id, before_json, after_json (changed fields only), reason, summary, undo_of, report_exercise,
                    status queued|applied|rejected ('running' is derived from status/content-job.json), result_reason (plain),
                    detail (technical), commit_hash, undone_by, created_at, finished_at
content_reports     id, user_id, exercise_id, lesson_id, pack_id, unit_id, track, reason native|target|audio|other, note (≤ 200),
                    snapshot JSON, ui_lang, status open|closed, resolution correct|fixed|dismissed, correction_id, created/updated/closed_at
child_messages      id, user_id, kind checked|fixed, text (in the child's language or the admin's own), report_id, exercise_id,
                    created_at, shown_at
```

`content_reports` and `child_messages` are in `USER_TABLES`; a reset removes those of the scope's lessons/exercises.
`content_corrections` has no `user_id` (it keeps the author's username when the account goes).

- **Practice, badges, daily goal** are described under the data model (005). The client resolves practice
  exercise ids in the packs it already loaded (`findExercise`); a new exercise type must get a `PRACTICE_TYPES` entry and a
  band in `practice/select.js`. A new badge: add it to `BADGES` (stable id) with locale keys `badges.<id>.title/.condition`
  in both files, and a `family` drawing in `BadgeIcon.jsx` if new.

009 (`009_attempt_run.sql`): `attempts.run` (TEXT NULL, the lesson run's `startedAt`) + index `(user_id, run)`. A later
answer in the same run updates `last_seen_at` and keeps `next_review_at` no earlier than it (older rows may have a strength-0 item with `next_review_at <
last_seen_at`, which `check:integrity` accepts at strength 0: due at once either way).

010 (`010_autoplay.sql`): `users.autoplay` 0|1 (default 1) — *Settings → Play words automatically* (`PATCH /api/auth/me
{autoplay}`); before it, a per-device switch in the lesson header.

011 (`011_problem_acks.sql`): `problem_acks (key PK, acked_at, acked_by, message)` — Admin → System → Problems *Acknowledge* /
*Acknowledge all*. `key` = the log source + the message with every number as `#` (`problemKey` in `ops/logs.js`); an entry
stays hidden while its key has an acknowledgement at or after its time (the newest occurrence shown, if a log's clock runs
ahead), so a new occurrence shows again. No `user_id` (the admin's username as text); rows older than 30 days are deleted when a
new one is written. The logs are never edited.

012 (`012_completion_run.sql`): `lesson_completions.run` (the run key the client sent, as `attempts.run`) with an index
`(user_id, lesson_id, run)`: the same run completed twice is stored once (the ±2 s rule on the clamped start remains for rows
without a run); index `attempts_practice (practice_session_id, exercise_id)`.

013 (`013_family_board.sql`): `users.show_on_board` 0|1 (default 1: *Settings → Show me on the family board*),
`users.board_hidden` 0|1 (default 0: the admin hides an account, Admin → Users), and

```
app_settings  key PK, value, updated_at, updated_by (the admin's username as text, or spelling:import)   — familyGoal: the family's XP per week (absent = 500);
              spellingBankRevision: the live spelling bank's revision (written with its cards by `npm run spelling:import`;
              its immutable audio store is audio/spelling/<revision>/)
```

That store's `manifest.json` is a file, not a table: `clips` maps each card's word and example sentence per track and speed to
a clip file, and `files[file]` carries the clip's byte count and `sourceFile` — the course file name the sealed clip was
rendered from, which is how a later import finds a pinned take in that store. The secret that seals those names
(`ANZO_SPELLING_AUDIO_SECRET`) is not in the database: it lives in `.env` next to `SESSION_SECRET`, and it is not part of a
backup of the database.

014 (`014_audio_lab.sql`) created `lab_votes`, the votes of a former Admin → Audio lab; 015 (`015_lab_both_bad.sql`, a table
rebuild) widened its `vote`; 018 (`018_drop_lab_votes.sql`) drops it.

016 (`016_listen_checks.sql`): `listen_checks (id, user_id, file, track, speed, text, kind word|short|sentence|text,
rerendered, verdict ok|bad, reason?, note?, heard_at)` — Admin → Listen check, one row per clip heard (in `USER_TABLES`). `file`
is the clip as heard: the latest verdict per file counts; a clip whose current file's latest verdict is Bad is the fix queue
(`server/src/lib/listen.js`, `scripts/audio-check/listen.js`). The Listen check's Audio quality table is computed from it
(`server/src/lib/quality.js`), and an authoring session can read it for a round of improvements.

021 (`021_theme.sql`): `users.theme` `'system'|'light'|'dark'` (default `system`, CHECK) — *Settings → Theme*
(`PATCH /api/auth/me {theme}`); the client mirrors it in `localStorage['anzo.theme']` so `client/public/theme.js` paints it
before the first frame, and forgets it at logout (the login screen follows the device).

022 (`022_audio_sample_votes.sql`): `audio_sample_votes (id, sample, row_id, user_id, vote new|old|neither, note?,
voted_at, UNIQUE (sample, row_id, user_id))` — Admin → Listen check → *Before release*: an admin's choice per row of a sample of
new recordings (the sample itself is the spool file `status/audio-sample.json`; `server/src/routes/sample.js`). In `USER_TABLES`.

023 (`023_spelling.sql`): the spelling mode's own tables, separate from lessons, practice and the content tables:

```
spelling_cards     id INTEGER PK (the revision row), card_id (spellingCardId(locale, word)), locale, word, example_sentence?,
                   category, archived 0|1, created_at, archived_at?, clue? (the reviewed explanation a round may show, NULL
                   when the card has none); live card ids are unique (partial index WHERE archived = 0),
                   so a corrected spelling gets a new card_id while the old row stays archived for the rows that name it
spelling_progress  (user_id, card_id) PK, strength 0..5, due_day 'YYYY-MM-DD' (Amsterdam, dueDay()), created_at, updated_at;
                   index (user_id, due_day)
spelling_runs      id, user_id, bank_revision? / card_ids? (at least one: the bank revision or JSON card set the run is pinned
                   to), prompt_secret (private per-run key for prompt-occurrence ids, backfilled by 029, never sent to the
                   client and backed up with the run), started_at, finished_at?, outcome completed|ended_early? (NULL while
                   open), pinned_cards? (JSON snapshot of the card text used by this run); open-run index (user_id) WHERE
                   finished_at IS NULL
spelling_attempts  id, run_id, user_id, card_id, first_attempt 0|1, submitted_text, correct 0|1, submitted_at; index
                   (run_id); a partial unique index on (run_id, card_id) WHERE first_attempt = 1
```

025 (`025_spelling_run_cards.sql`): `spelling_runs.pinned_cards` stores each newly opened run's selected card text (word,
locale, example sentence and category, plus the card's `clue` since 031) as JSON. Prompts and grading use this snapshot so
an in-place bank edit cannot change an open round; the live or archived card row must still exist. Existing runs with NULL
`pinned_cards` retain the legacy live-then-archived row lookup. The pinned clue is what the round shows — never the live
row's later text, and `null` for a pin that carries none (an old pin, or a run without pins).

031 (`031_spelling_clue.sql`): `spelling_cards.clue` — the explanation the card may show on request: the displayed form
the validator produced (`server/src/spelling/clues.js`) or NULL for a card without one. The CHECK repeats the display
rules (text of 8 to 160 characters, no NUL), so neither an empty string nor a number can be stored; it never replaces the
validator. The column is NULL on every existing row, so a bank without clues keeps working and a migration never invents a
text. The clue is written by the import out of the reviewed sidecar and is **not** part of the bank revision
(`server/src/spelling/revision.js`): it is text a round shows, never something the voice says, so a clue-only change
keeps the revision, the audio store and every clip URL.

032 (`032_show_clue.sql`): `users.show_clue` 0|1 (column default 0) — *Settings → Tipp immer anzeigen* / *Always show the hint*
(`PATCH /api/auth/me {showClue}`). The round starts its hint toggle from this account setting and writes the same field
when the child folds or unfolds the hint; the setting only changes the starting state on the next card, never the grade,
the schedule or an open round's pinned cards.

033 (`033_show_clue_default.sql`): changes the default of `users.show_clue` to 1 — the hint starts unfolded for every
account. The migration sets existing rows to 1; new accounts get 1 from `lib/users.js` (`ROW_DEFAULTS`), since SQLite
cannot alter a column DEFAULT in place. The setting stays per account switchable (`PATCH /api/auth/me {showClue:false}`),
and the `CHECK (show_clue IN (0,1))` remains.

034 (`034_spelling_practice.sql`): one nullable JSON allowlist on the account for the learner's own package choice:

```
users + spelling_practice_pack_ids   JSON array of opaque package keys | NULL (no own choice)
```

NULL (the value on every existing row, seed and new account; no backfill) lifts the own choice and leaves the words
allowed by the admin filters. An empty list, an unknown key or a hand-edited non-string element allows nothing — never
a fallback to the whole bank; the CHECK accepts only a JSON array or NULL, and the strings are filtered with the same
`scopeEntries` pattern as the admin lists (`spellingPracticePackIdsOf` in `server/src/lib/users.js`). The column belongs
to `USER_TABLES` through `users` (no new table), is not part of `COLUMNS`/`SCOPE_COLUMNS`/seed inserts, and neither a
progress reset nor `spellingScope: null` touches it; only `PUT /api/spelling/packs/selection` (the learner) and the
admin's explicit `resetSpellingChoice: true` write it.

The package catalog lives in code (`server/src/spelling/packs.js`): six fixed opaque keys with fixed `titleKey`s
(`spelling.pack.<key>`), default labels `Klasse 1`…`Klasse 6` and order 1..6. The optional local file
`config/spelling-levels.local.json` (or `ANZO_SPELLING_LEVELS_FILE`) may override only `labels` and `order` of those six
keys; unknown keys, wrong types, duplicate/overlapping labels or duplicate orders make the catalog defective (routes
answer 503 `packs_unavailable`, never a silent fallback). The effective filter is live cards ∩ admin categories ∩ admin
focus ∩ the union of labels of the chosen packages (a package's labels are exact CSV labels; labels outside every package
stay in the unrestricted mode only). `SCOPE_SQL` in `server/src/spelling/runs.js` binds the expanded labels as a JSON
text array (`json_each`, `type = 'text'`, `COLLATE BINARY`); when the expansion is empty it binds `'[]'`, never NULL.
`summary.scope` keeps its admin-only meaning; the new `summary.practice` block and `GET /api/spelling/packs` report the
effective numbers, `practised` being live matching cards with a `spelling_progress` row (at least one stored answer, a
wrong first attempt included, retries not double-counted). The packs API's opaque `version` is an HMAC over account id,
the three stored account lists, the bank revision and the catalog digest, keyed with the session secret; a progress
change alone leaves it unchanged, a stale version is a 409 `selection_stale`.

A spelling round selects due reviews first, ordered by oldest due day and then card id. It targets 10 cards (hard ceiling 12), with a best-effort six-card floor. With no reviews due, up to six fresh cards may be served; when reviews are due, fresh cards are capped at three and at one third of the selected round. The six-card floor is never reached by exceeding that third cap, so a round with reviews may be shorter than six, and it is never padded by adding reviews that are not due. A pool smaller than six is served whole, and no available cards returns `no_cards`. The selection and retry order are implemented in `server/src/spelling/queue.js`.

The first attempt is the only attempt that moves a card's schedule: a correct answer raises strength by one (maximum 5), while a miss resets it to 1 and makes it due the next Amsterdam calendar day. A submission names one prompt, one occurrence of a card, not merely the card: the prompt the round is waiting for is answered exactly once even when the answer repeats the first attempt's text, while a prompt already answered replays its stored verdict without writing. A missed first attempt is scheduled after five intervening cards when the remaining round permits it, and one later attempt is stored as the unscored retry without changing the schedule. If too few cards remain for that gap, the retry is dropped and the next-day schedule remains. The partial unique index enforces one first attempt per (run, card). A run has exactly two one-way terminal transitions: `open → completed` only on request and only with an empty queue, which settles its awards and records the practice day, and `open → ended_early` on an explicit request, which settles nothing and records no practice day. Both keep every stored attempt and schedule, and both are final: a repeat returns the stored outcome, and no prompt is skipped on the way (a round whose prompt cannot be served is ended, never stepped over). `spelling_progress`, `spelling_runs` and `spelling_attempts` are in `USER_TABLES`; `spelling_cards` belongs to the shared word bank, so deleting an account leaves it.

024 (`024_spelling_attempt_schedule.sql`): `spelling_attempts` + `schedule_strength` and `schedule_due_day`, the schedule stored with a first attempt so a replay returns what that attempt did after later runs moved the card.

026 (`026_spelling_scoring.sql`): spelling's own score, separate from lesson and practice XP:

```
spelling_attempts + eligible 0|1 (a correct first attempt, due or new; a miss and a retry are never eligible),
                    awarded_day 'YYYY-MM-DD' | NULL (the Amsterdam day its answer was submitted, which owns its five
                    points), award_rank 1..10 | NULL
daily_goal_days   + spelling_only 0|1 (1 = the goal was reached by spelling points only, with no course XP that
                    day; existing rows are 0)
```

Five points per awarded word, a correct first attempt, due or new (`XP_SPELLING_DUE`), at most ten awarded words per learner per Amsterdam day across every bank and revision (`SPELLING_DAILY_CAP`).
Completion is the only settlement point: inside one transaction that re-checks ownership, the terminal state and the empty queue, it groups the run's eligible first attempts by the Amsterdam day each answer was submitted and allocates each day's remaining slots to them in attempt order. A round spanning midnight therefore spends each day's own allowance, and the answer day decides the board week; the practice day stays the completion day.
A replay reads the stored `awarded_day` rows, so it never awards again; the unique index on `(user_id, awarded_day, award_rank)` enforces the ten-a-day rule in SQL.
A completed run marks its Amsterdam day as a spelling practice day even when it awards nothing; an open or early-ended run does not. That practice day is its `spelling_runs` row, and settlement also checks goal attainment on every Amsterdam day an award was earned, independently of the completion day (a Sunday answer settled after midnight records Sunday, at the target stored with its answers). The completion day itself is judged by the target now in force, so lowering the goal that day still counts. A `daily_goal_days` row represents a day that reached its goal, at the target it reached; a legacy row whose stored XP never met its stored target can be claimed under a later lower goal. For a snapshot-less answer day, the target falls back to the current target; later goal changes on an already-settled answer day are not retroactively known.

028 (`028_ui_lang_check.sql`): `users.ui_lang` loses its `'nl'|'en'` CHECK; supported values are validated against
`server/src/lib/langs.js` (`UI_LANGS`) and mirrored by the client's UI-language validation and `client/src/i18n/` catalogs.
Adding a language needs no further database migration. The table is rebuilt, as 008 did for `native_lang`.
Spelling points count toward the daily goal and the daily-goal week, but not toward `user_stats.xp`, the course streak, or course badges; the goal-week badge counts only `spelling_only = 0` days.

027 (`027_spelling_goal_snapshot.sql`): `spelling_attempts.goal_at_answer` stores the daily goal in force when a first attempt was answered (NULL on a retry and on rows written before this migration). Settlement judges an answer day earlier than the completion day by the last snapshot among its awarded answers, so a goal raised overnight cannot turn yesterday's reached goal into a miss; the completion day keeps using the current target, so lowering the goal that day still counts. Past targets are only known from the moment this ships: a snapshot-less answer day falls back to the current target, and a goal change later on an already-settled answer day is not retroactively known.

029 (`029_spelling_prompt_secret.sql`): `spelling_runs.prompt_secret` is a private per-run key for prompt-occurrence ids, backfilled for every existing run. A prompt id is an HMAC of the run id, card id and occurrence under this key, so it is stable for the run but not derivable from the word; the secret is never sent to the client and is backed up with the run.

030 (`030_spelling_scope.sql`): two nullable allowlists on the account itself, so a selection belongs to the account and nowhere else:

```
users + spelling_categories       JSON array of CSV category labels | NULL (no restriction)
      + spelling_focus_card_ids   JSON array of spelling card ids | NULL (no restriction)
```

NULL means unrestricted and an empty array an explicit selection of nothing; both columns read SQL NULL on every row that
exists at migration (no backfill) and default to NULL for new and seeded accounts, and a CHECK allows only a JSON array or
NULL. The elements are
validated in the admin write path (`server/src/lib/users.js`): at most 128 entries, categories non-empty strings already
trimmed and distinct (compared with `BINARY`, so case and spacing count), card ids 16 lowercase hex, and the category list
at most 16 KiB encoded. A newly added value must exist in the live bank; a stored value stays valid after its category or
card goes away, so an import can change eligibility but never a learner's saved choice.

The selection filters the round's candidate pools in SQL, before the queue policy runs (`candidatesFor` in
`server/src/spelling/runs.js`, using `json_each` on the bound lists): each pool (due reviews, and fresh cards) is filtered by
the intersection of the two configured allowlists, so a card must pass every dimension that is set. `selectRound` is
unchanged, and a bank whose selection matches no live card yields no round at all — never a fallback to the whole bank.
`docs/developer/architecture.md` describes the resulting Home/Start states.

Both lists are written through the admin account form and API, one dimension at a time: the levels come from the live
catalog (`GET /api/admin/spelling/categories`) and the focus words from a bounded live search
(`GET /api/admin/spelling/cards?q=`, a literal case-sensitive substring on `word`, 50 results plus `hasMore`). A focus id
is `spellingCardId({ locale, word })`, not a revision row, so a corrected word is a new id while a new example sentence or
category keeps it. `GET /api/admin/users/:id` reads the stored ids back as `spellingFocusCards`, taking the live row for a
card and otherwise the most recent archived revision (`ORDER BY archived, id DESC LIMIT 1`) so an inactive word can still
be named and removed; an id with no row at all comes back as itself with `live: false`. Reading back neither re-adds nor
drops an entry, and the word search never appears in a learner response.

A scope change touches no schedule and no open round: `spelling_progress` rows are never deleted, re-dated or reset, so a
card that leaves the selection and returns is due or still in the future, never fresh. An open run keeps its `card_ids`,
`pinned_cards` and bank revision pin and finishes from them; the narrower selection applies to the next new round. Both
columns belong to the account row, so `USER_TABLES` is unchanged and deleting the account removes them with it.

019 (`019_listen_compare.sql`) created `listen_compare`, the votes of a former voice compare round; 020
(`020_drop_listen_compare.sql`) drops it.

017 (`017_clip_rerecords.sql`): `clip_rerecords (id, author, track, speed, text, old_file, new_file?, entry_json?, unpin,
flags_old?, flags_new?, status making|review|keeping|kept|dropping|dropped|failed, result_reason?, detail?, commit_hash?,
report_exercise?, created_at, finished_at?)` — *Record again*, one row per request (`server/src/ops/rerecord.js`). `author` is
a username (no user id: like `content_corrections`, the history outlives an account).

**Family board** (`server/src/lib/board.js`): this week only, Monday–Sunday on Amsterdam calendar days (`weekOf`, pure date
arithmetic, so DST never moves a day); per member: XP this week (lessons + practice, `activityRows`), the 7 days with a finished
lesson or practice session, the effective streak; sorted by XP (equal XP shares a rank and is listed alphabetically by display name). The
crown: last week's highest XP above 0 among today's members (each of a tie). Members: `show_on_board = 1 AND board_hidden = 0`;
the family goal counts the members' XP. Nothing is stored per week: the board is computed from the completions, so it "resets"
every Monday by itself, and a progress reset (which removes completions) lowers that week's XP as it lowers the total.
The board's `?view=spelling` answer uses the same week, membership and viewer rules, but its points are awarded spelling
attempts (`awarded_day`, `spellingXpOnDay`) and its practice days are completed spelling runs (`spellingPracticeDays`), never
`daily_goal_days.spelling_only` (a day with both course work and spelling has that flag at 0). It lists only members with
spelling activity, and carries no goal, streak or crown: spelling never enters the course board.

**Texts** (B1): reading, dialogue, listening, order and cloze exercises are recorded like any exercise (one question = one
exercise for the first-try score, XP and practice). A cloze moves the strength of its `items` (its gap words); a comprehension
question or an ordering (`TEXT_QUESTION_TYPES`) only marks the text's words as seen (`recordAttempt` `touchOnly`: `last_seen_at`,
no strength move, never "recently wrong"); "My mistakes" counts and plays only `PRACTICE_TYPES`; practice may pick a cloze, never
the others (`PRACTICE_TYPES`). **Preview packs** never hold progress: learners cannot reach them, admin preview play stores
nothing, and course resets, the admin's progress view and report, practice candidates and level badges leave them out. A level
moved back from available to preview keeps its progress: practice skips it and `check:integrity` warns. A lesson
open across a content reload completes with any playable count it had before (`knownCounts` in `store.js`).

**Branch packs** (manifest `branch`, `after`): progress rows like any pack's; course progress (`/api/courses`, Admin →
Users) counts the core packs only (`corePackIds`); a branch is never a `start_pack` (`checkStartPack`, the seed check, the admin's
start-level select); its level badge `level-<pack>` is earned like any level's; resets by pack or course include it.

**Extra lessons** (`lesson.extra`, *Extra oefening*): optional. Progress per level (`/api/content/tracks`, `/api/courses`,
the admin report) counts `requiredLessonIds` (the pack's lessons without extra ones); unit and level badges ignore extra
lessons; a reset of a level or course removes their progress like any lesson's (`lessonIds` keeps them).

## Courses (007, 008)

```
user_courses  (user_id, track) PK, start_pack NULL (= the course's first available level), enrolled_at, hidden 0|1
users         + active_track NULL, can_self_enroll 0|1 (default 1), audience 'child'|'adult' (default child; admins adult)
              − track, − start_pack (008 rebuilds the table; native_lang keeps no CHECK: NATIVE_LANGS in lib/langs.js)
```

- **007** enrolled every learner in their `track` with its `start_pack` (active), and every other course they had progress
  in (an earlier track: lesson/attempt/item/practice rows) as a *hidden* enrolment, so all progress belongs to a course.
- **008** rebuilt `users` without `track`/`start_pack` (a CHECK named `track`), in a `-- anzo:foreign-keys-off` migration.
- **Course** = a manifest track + its `native` + its `target` (the language it teaches: `fr-en` teaches `fr` to
  English speakers — `docs/developer/content.md` → *Target language and variant courses*). Progress, enrolment and ids key on the
  track id; grading, clips, trace and word list on the target. `offeredCourses(content, nativeLang)`: courses whose `native` is the
  learner's, with at least one available level; `comingCourses`: those without one yet (the course sheet's *Coming soon*:
  for English speakers, a course whose levels are all still `planned`). `visibleCourses`: enrolments not hidden *and* offered (an enrolment in a course
  not offered — the native language changed — stays in the table, invisible, and returns when the language does).
  `activeCourse`: `users.active_track` when visible, else the first visible enrolment, else none (`lib/courses.js`).
- **Rules:** learners (role `child`) and the admin (`canLearn`, `LEARNER_ROLES` in `lib/courses.js`) enrol by
  the same offering rule (their `native_lang`: an admin whose native language is English is offered Dutch); adding needs
  `can_self_enroll` for a learner (an admin may always, also for himself);
  "remove" = `hidden = 1` (progress kept; adding again restores, keeping the start level); hiding the active course makes
  the next visible one active; switching (`PUT /api/courses/active`) is always allowed between visible courses.
- **Per course:** path, lessons, level header and sheet, start level, practice (`practice_sessions.track` = the active course),
  words learned, level badges (`level-<pack>`, listed for the visible courses plus any earned elsewhere), the admin's lesson
  table and report (`?track=`), reset scope. **Per learner:** total XP (= Σ completions + Σ practice), streak, daily goal and
  goal days, the other badges. XP per course (`xpByTrack`): completions by the lesson's track (content, else the track whose
  id prefix the lesson id starts with — `fe-` → `fr-en`) + practice sessions by their track.
- **The admin as a learner:** his own Home (`/`, and `/my-levels` for his level sheet; his `/levels` stays the every-track page
  with previews), lessons, practice, profile and self-reset work as for any learner; `/api/content/tracks?mine=1` gives him the
  learner view; his 🚩 is hidden (reports go to the admin). Admin → Users shows his courses and progress like anyone's. Integrity,
  reset and deletion treat his rows like a learner's.
- **Integrity:** every progress row's course is one the user is (or was: hidden) enrolled in; `active_track` is enrolled and
  not hidden; enrolments name manifest tracks and start levels of that track; `native_lang` is in `NATIVE_LANGS`.
- **Audience:** `messageKey(kind, audience)` (`ops/reports.js`, client `lib/audience.js`): `messages.<kind>Adult` for adults;
  the 🚩 ⓘ text is `report.infoTextAdult`. Every locale has every variant.

