# API

Part of the developer docs (`CONTRIBUTING.md` → *Developer docs*). Every route, the shapes of answers and how typed answers are graded.

An admin who must still replace a seeded or reset password gets 403 `must_change_password` on every route but `/api/auth/*`
(his learner routes too). Every `/api` answer carries `Cache-Control: no-cache` (revalidated: an unchanged pack costs a 304) and every error answer
(status ≥ 400) `no-store`, so no browser, service worker or proxy keeps an error (a cached error once kept a working app looking broken). Request log lines
carry the client `ip`. Every write (POST/PATCH/DELETE) whose `Origin` header names another host is refused with 403 `bad_origin` (requests without
`Origin`, e.g. curl and the tests, pass). Only the peer named by `ANZO_TRUST_PROXY` (default loopback; in production: the reverse proxy)
may set `X-Forwarded-For`/`-Proto`. Sessions roll: every answer extends the login by 30 days. A password change (own, or by the
admin) logs that account out on every other device. An attempt on an exercise hidden by an admin correction after the
lesson or practice session opened answers `{ correct: true, retired: true }` and is not stored; a practice session completes
without it.

```
GET  /api/live                                     public  200 { ok: true } — process + event loop only (a reverse proxy health check, watchdog)
GET  /api/health                                   public  200 { ok: true, version, packs } | 503 { ok: false, version, problems: [string] }
                                                           (DB SELECT 1 + users readable; every available pack loaded and the audio manifest
                                                           with 0 missing clips — per request, from the current content)
GET  /api/users/profiles                           public  login grid (show_on_login = 1, by display name) { profiles: [{username, displayName, avatar, avatarBg, uiLang}] }
POST /api/auth/login {username,password,uiLang?}   public  { user } | 401 | 429 (10 failed/min/IP, or 20 per account per 15 min); a valid uiLang is
                                                           saved to THIS user only on success
POST /api/auth/logout                                      204
GET  /api/auth/me                                          { user (incl. mustChangePassword, uiLang, nativeLang, audience, activeTrack (the effective active course),
                                                           avatar, avatarBg, canSelfReset, canSelfEnroll, showOnLogin, dailyGoal (null = not chosen), soundEffects, autoplay, showClue), stats }
PATCH /api/auth/me {uiLang?,avatar?,avatarBg?,dailyGoal? (20|50|100),soundEffects? (bool),autoplay? (bool),showClue? (bool),showOnBoard? (bool),theme? (system|light|dark)}   { user } | 400 invalid_preferences
POST /api/auth/password {current,next}                     204 | 400 wrong_current_password | password_too_short
GET  /api/content/tracks[?mine=1]                          { tracks: [{id, target, name, native, mascot, startPack? (learner), packs}], active, contentVersion }
                                                           learner: the visible courses (enrolment order); admin: every track (preview rows,
                                                           his own progress) — with ?mine=1 exactly the learner view (his own Home, lessons, practice)
GET  /api/courses                                          learner or admin (his own courses): { active, courses: [{track, target, mascot, startPack, progress, xp}],
                                                           offered: [{track, target, mascot, restore}], soon: [{track, target, mascot}] (for the native
                                                           language, no available level yet: Coming soon), canSelfEnroll (always true for an admin), nativeLang }
POST /api/courses {track}                                  add or restore, and make it active: 201 (the list) | 403 self_enroll_off | 400 course_not_offered
PUT  /api/courses/active {track}                           switch (stored on the server) | 404 not_enrolled
DELETE /api/courses/:track                                 hide (progress kept) | 403 self_enroll_off | 404 not_enrolled
GET  /api/content/packs/:id                                404 not available, 403 other child's track; `track` = the course, `language` = the
                                                           language it teaches (lang attributes; fr for fe-a1-1)
GET  /api/content/packs/:id/path                           the same checks: { id, track, cefr, title, units: [{ id, title, icon, lessons: [{ id, title,
                                                           extra? }] }] } — what Home's path needs (a lesson loads only its own pack)
GET  /api/progress/me                                      { stats, lessons: {id: {best_score, times_completed}}, today: {goal, chosen, xp, reached}, practice: {unlocked, due, mistakes} }
POST /api/progress/attempt {lessonId,exerciseId,answer,firstTry?}    learner only, a course they see (not necessarily the active one);
                                                           400 invalid_answer for an answer no exercise takes (a string > 400 chars, a list > 24)
POST /api/progress/lesson/:lessonId/complete {firstTryCorrect,total,startedAt?}   { xpEarned, score, stats, dailyGoal: {goal, xp, reached, reachedNow}, badges: [{id, family, n?, cefr?, title?}], duplicate? }
                                                           the same run sent twice (same startedAt, ±2 s) is stored once: the repeat
                                                           returns the stored result with duplicate: true and awards nothing
GET  /api/practice/summary                                 { unlocked, due (vocabulary due), mistakes }
POST /api/practice/start {mode: 'due'|'mistakes'}          201 { session: { id, mode, exercises: [{id, lessonId, packId}] } } | 409 practice_locked | no_mistakes
POST /api/practice/:id/attempt {exerciseId,answer}         like a lesson attempt; the exercise must be in that session; first_try computed server-side
POST /api/practice/:id/complete {startedAt?}               { xpEarned, score, firstTryCorrect, total, stats, dailyGoal, badges } | 400 practice_incomplete | 409 practice_finished
GET  /api/spelling/summary                                 learner: can this child practise spelling now? { bank: {published, words}, scope?: {words, categoryCount,
                                                           focusCount}, practice?: {words, practised, canChoose, packCount, unavailable?}, due (words due today),
                                                           fresh (never seen), openRun: {id, startedAt} | null, canStart,
                                                           reason: null | no_bank | no_scope_words | nothing_due | no_cards | packs_unavailable }. Spelling is no
                                                           course: it only reads the spelling bank and this learner's words. scope is the admin dimensions only
                                                           (absent without an admin restriction; stored list lengths and live cards before the own choice), and
                                                           practice appears only when an own package choice is stored: words = effective live words after all three
                                                           filters, practised = effective live cards with a spelling_progress row, packCount = stored key count (never
                                                           keys/labels/words/card ids), canChoose = true. The effective selection is live cards ∩ admin categories ∩
                                                           admin focus ∩ own packages, used identically for due/fresh, counts, reasons and starts. no_scope_words
                                                           means the effective selection matches no live word; the reason order is no_bank, no_scope_words, nothing_due,
                                                           no_cards. A defective local package catalog with an own choice keeps this answer readable as
                                                           practice: {words: null, practised: null, canChoose: true, packCount, unavailable: true} with canStart: false,
                                                           reason: packs_unavailable (an open run still wins canStart); without an own choice the admin pool stays usable.
                                                           An open run remains resumable across bank, scope and catalog changes, using the card text pinned at start
GET  /api/spelling/packs                                   learner (any signed-in account, own account only from the session): { mode: 'all' | 'selected', canChoose: true,
                                                           version (opaque account-bound token), allowedWords, packs: [{key, titleKey, words, practised, selected}] }.
                                                           packs lists every package released by the admin categories (also with words: 0, so their number never
                                                           reveals focus hits), ordered by catalog order; words = live cards in that package within admin release ∩
                                                           focus (before the own choice), practised = those with a progress row (at least one stored answer, a wrong
                                                           first attempt counts too, no double count on retry), selected = key in the stored own list (false in mode
                                                           all). allowedWords = live cards in admin release ∩ focus including labels outside every package. Numbers,
                                                           titleKey constants, mode and the opaque version only: no labels, words, card ids, pins or raw bank revision.
                                                           mode all means the stored column is SQL NULL; null in the column lifts the choice, [] is an explicit choice of
                                                           nothing. 503 {error: packs_unavailable} when the local catalog is defective
PUT  /api/spelling/packs/selection {mode, keys?, version}   learner: replace the own package choice. mode 'all' without keys (stores SQL NULL) or mode
                                                           'selected' with a non-empty duplicate-free list of string keys; no foreign body fields. Returns the fresh
                                                           view in the same shape as GET /api/spelling/packs. 400 {error: invalid_selection} for every shape error,
                                                           empty list, duplicate, unknown, unreleased or focusless key (no per-key 404/403 and no key echoed); 409
                                                           {error: selection_stale} for a missing, wrong-typed or stale version (the version is checked before
                                                           membership, inside one immediate transaction that re-reads account, release, catalog and own choice; progress
                                                           changes never change the version); 503 {error: packs_unavailable} for a defective catalog. Only
                                                           users.spelling_practice_pack_ids is written. Existing 401/403 (unauthenticated, must_change_password,
                                                           bad_origin) apply
POST /api/spelling/runs                                    learner, empty body (a spellingScope in the body is ignored): start a round, or resume this learner's
                                                           unfinished run, even across bank changes →
                                                           201 { created: true, state } | 200 { created: false, state } (a second tab converges on the same
                                                           run) | 409 no_bank / no_scope_words / nothing_due / no_cards (only when no run is open) | 503 packs_unavailable
                                                           (only a new round with an own choice while the catalog is defective; resume still works). The stored
                                                           selection is read inside the same immediate transaction that starts the run, so a concurrent import or
                                                           account edit cannot slip between the check and the start
GET  /api/spelling/runs/:id                                learner: a round's state, and reading starts, changes and extends nothing: { run: {id, startedAt,
                                                           finishedAt, outcome, finished}, answered, total (prompts in the round: answered plus the queue, which
                                                           gains the delayed retry of a miss), finished, current: {promptId, lang, word, sentence, clue} | null,
                                                           promptError: 'audio_missing' | 'card_missing' | null, result } | 404 run_not_found (another learner's run is that
                                                           same 404). lang is the card language's two-letter audio track (for the input's keyboard); word and sentence are
                                                           {audio, audioSlow} clip URLs from the published manifest; a missing clip is promptError instead of typed text or
                                                           another word's audio. clue is the card's explanation as this round pinned it — a string, or null when the card has
                                                           none, and never absent; see *Explanations* below
POST /api/spelling/runs/:id/attempt {promptId, answer}     learner: { attempt: {attemptId, promptId, firstAttempt, correct, answer, expected (only when
                                                           wrong), firstDifference, differences, segments, strength, dueDay, replayed}, state } — state is the round as it
                                                           stands now, so its current prompt is the next one to answer. 409 prompt_stale (that prompt is no
                                                           longer current: read the state and answer what it names; nothing was stored) | run_finished |
                                                           card_not_found (the pinned card is gone: read the state, which reports it as promptError
                                                           card_missing) | 400 invalid_prompt / invalid_answer. A prompt is one occurrence, so the delayed retry
                                                           accepts its own answer even when it repeats the first miss; a replay of the same answer to
                                                           the same prompt returns the same verdict and stores nothing
POST /api/spelling/runs/:id/complete                       learner: { result: {runId, outcome, startedAt, finishedAt, answered, correct}, replayed } | 409
                                                           run_incomplete (the engine still requires an answer) | 404 run_not_found. An open run closes only by finishing or
                                                           ending explicitly. Finishing is one-way: a repeat answers with the stored result and awards nothing
POST /api/spelling/runs/:id/end                            learner, empty body (Content-Type: application/json optional): end a round whose prompt cannot be served →
                                                           { result: {runId, outcome, startedAt, finishedAt, answered, correct}, replayed } | 404 run_not_found. An
                                                           early end settles no awards and records no practice day; only /complete settles. Ending is one-way too: a
                                                           repeat, and /complete after it, answers with the stored result (outcome ended_early)
GET  /api/profile                                          { user, stats, wordsLearned (active course), courses: [{track, xp, wordsLearned, lessonsDone}], dailyGoal,
                                                           goalWeek: [{day, xp, reached}], badges: [... track? (level badges), earnedAt|null, count?] }
POST /api/progress/reset {scope:'track'|'pack',track?,packId?,password,confirm}   self-service, a course the learner sees (track default = active):
                                                           403 reset_not_allowed unless can_self_reset;
                                                           400 invalid_scope | wrong_password | confirm_mismatch (word = settings.resetWord of the user's ui_lang)
GET  /api/admin/users                                      admin (403 forbidden; 403 must_change_password until the admin changes a seeded/reset password)
                                                           { users: [… courses: [{track, hidden}]], nativeLangs, audiences }
POST /api/admin/users {username,displayName,role,nativeLang?,audience?,uiLang,avatar,avatarBg,password,mustChangePassword?,showOnLogin?,
                       canSelfReset?,canSelfEnroll?,course?: {track, startPack?},
                       spellingScope?: {categories?: string[] | null, focusCardIds?: string[] | null} | null}
                                                           (course: the first course, same transaction) 201 { user, spellingFocusCards, spellingPractice } | 400
                                                           { error: invalid_user, fields: {field: code}, min? }. A missing spellingScope creates an
                                                           unrestricted account; the account, its first course and the selection are created together or
                                                           refused together
GET  /api/admin/users/:id                                  { user, spellingFocusCards, spellingPractice } | 404 user_not_found. The detail, create and patch
                                                           envelopes add user.spellingScope: {categories: string[] | null, focusCardIds: string[] | null}; null is no
                                                           restriction, [] an explicit selection of nothing, and spellingPractice: {mode: 'all' | 'selected', packCount,
                                                           words} for the learner's own package choice (numbers and mode only; words is null for an own choice while the
                                                           catalog is defective; spellingScope: null does not clear the own choice). spellingFocusCards describes the
                                                           stored focus ids:
                                                           [{cardId, locale, word, category, live}] from the live row, else the most recent archived revision, else
                                                           the bare id with null fields and live: false; [] when there is no focus list. The admin listing, /auth/me
                                                           and publicUser have neither scope, focus nor practice readback; a restricted learner summary carries counts
                                                           only, and a graded attempt keeps its post-grade correction contract (the submitted answer, and the expected
                                                           spelling for that occurrence). No learner response carries a scope, a raw label, a card id or a pin
PATCH /api/admin/users/:id {…all but username, password?, boardHidden? (bool), spellingScope?, resetSpellingChoice?}  { user, spellingFocusCards, spellingPractice } | 400 invalid_user
                                                           (fields: spellingScope, spellingScope.categories or spellingScope.focusCardIds, resetSpellingChoice; code invalid |
                                                           unavailable) | 409 last_admin | cannot_demote_self. An omitted spellingScope keeps both dimensions; null
                                                           clears both; an object replaces each list it names and keeps the other (focusCardIds: null clears only
                                                           focus). resetSpellingChoice accepts only the boolean true (also alone; create rejects it) and clears only the
                                                           learner's own package choice (users.spelling_practice_pack_ids = NULL), atomically with a spellingScope change
                                                           and under the same immediate write lock; spellingScope: null never touches the own choice. Each list holds at
                                                           most 128 entries, ids are 16 lowercase hex (a stable card id, not a row id),
                                                           and a newly added category or id must be live in the bank, so a stored selection survives a rename or an
                                                           archived word. A focused word may lie outside the selected categories: the two intersect when a round is
                                                           selected. Every invalid dimension is reported and nothing is written; the check and the write share one
                                                           immediate transaction
GET  /api/admin/spelling/categories                        admin: { categories: [{category, words}] } — the live bank's labels with their live word counts,
                                                           sorted byte for byte; [] for an empty bank. Operator data: a label can itself be a target word
GET  /api/admin/spelling/cards?q=…                         admin: { cards: [{cardId, locale, word, category}], hasMore } — the live words whose word contains the
                                                           query as a literal, case-sensitive substring (instr(word, ?)), ordered by word, locale, card id; at most 50
                                                           cards, hasMore when more matched. The query is trimmed and NFC-normalised and must then be 1..100 UTF-16
                                                           units: 400 { error: invalid_query } otherwise. Operator data: never sent to a learner
DELETE /api/admin/users/:id {confirmUsername}              204 | 409 last_admin | cannot_delete_self | 400 confirm_mismatch
POST /api/admin/users/:id/password {next}
GET  /api/admin/users/:id/courses                          the user's courses incl. hidden (hidden, offered) + offered ones not enrolled
PUT  /api/admin/users/:id/courses/:track {startPack?, hidden?, active?}   enrol / restore / hide / start level / make active | 400 course_not_offered,
                                                           invalid_start_pack | 404 not_enrolled
GET  /api/admin/users/:id/progress?track=                  one course's lessons (default: the active course)
GET  /api/admin/users/:id/report?track=                    { user, track, summary (+ courseXp), days (30, all courses), accuracy (by type, first tries, 30 days / all time), weakest (20) }
POST /api/admin/users/:id/progress/reset {scope:'track',track?}|{scope:'pack',packId}   → {packIds, deleted, xpBefore, xpAfter, stats}
POST /api/reports {exerciseId, reason: native|target|audio|other, note?}   child: 201 | 200 (updated: same exercise, report still open, within 7 days;
                                                           a closed report keeps its outcome and a new one is created) | 429 report_limit (10/day)
GET  /api/messages                                 child's unshown one-time messages [{id, kind: checked|fixed, text, badge?}]
POST /api/messages/:id/shown                       204
GET  /api/admin/inbox                              { groups: [{exerciseId, count, reasons, reports, seen, correctAnswer, clips, current, items, hidden}] }
POST /api/admin/inbox/:exerciseId {action: correct|dismiss|fixed, message?: true|string}   { closed, messages } | 404 no_open_reports | 400 invalid_action
                                                   (fixed: fixed outside Corrections, e.g. new audio — resolution fixed, the "fixed" message, badges checked)
GET  /api/admin/summary                            { openReports, queuedCorrections, systemLevel }
GET  /api/admin/system                             { level, tiles: [{id, level, data}], problems (last 14 days, 50 at most, redacted, each with its
                                                   `key`; acknowledged ones left out), acknowledged (how many are hidden), restarts }
POST /api/admin/system/problems/ack {key}|{all:true}   hide one problem (its key) or every problem shown until it is logged again →
                                                   { problems, acknowledged } | 400 invalid_ack | 404 problem_not_found
GET  /api/admin/system/diagnostics                 { text (header first, redacted, ≤ 25 KB), bytes, filename }
GET  /api/admin/corrections/search?q=              { vocabulary, sentences, exercise } — every course's items, French for English speakers
                                                   (fe…) too; a row: {id, kind, target, native, track, targetLang, nativeLang, sharedWith: [{track,
                                                   nativeLang}] (the other courses built from the same French text), packId, cefr, levelTitle (the
                                                   manifest title map), level (legacy: the CEFR and Dutch title in one string), unitId,
                                                   unitTitle (in the course's native language), exercises}
GET  /api/admin/corrections/item/:id               { item (+ the same cefr, levelTitle and unitTitle; editable from the source YAML, exercises as
                                                   admin views) }
GET  /api/admin/corrections/exercise/:id           { exercise }
POST /api/admin/corrections/preview {id, after}    { before, after, usedIn, audioChange, sharedWith (only when the target text changes), exercises: [{before, after,
                                                   mayChange}] } | 400 invalid_correction | nothing_changed. An fe item's `native` is its English meaning (the
                                                   `en` layer of content/src/fr; only that course changes); its `target` is the French shared with the fr course
POST /api/admin/corrections {id, after: {target?, native?, acceptAlso?}, reason?, reportExercise?}   201 { correction } (queued; stub: applied)
POST /api/admin/corrections/hide {exerciseId, reason, reportExercise?}   201
POST /api/admin/corrections/:id/undo               201 | 409 cannot_undo
GET  /api/admin/corrections[/:id]                  history { corrections, queue } / one
GET  /api/family                                           any account: the family board, this week only (Monday–Sunday, Amsterdam):
                                                           { week: {start, end, days[7], today}, goal: {target, xp, reached},
                                                           members: [{id, displayName, avatar, avatarBg, xp, days[7] (practised), daysPractised,
                                                           streak, rank (equal XP shares it), crown (last week's top), me}],
                                                           viewer: {shown, switchedOff, hiddenByAdmin} } — members: show_on_board and not board_hidden,
                                                           by XP, a tie alphabetically by display name; goal.xp = the members' XP this week.
                                                           ?view=spelling returns the same envelope for spelling only: members who earned spelling
                                                           points or completed a spelling round this week (xp = spelling points, days = completed
                                                           rounds), goal: null, streak: null, crown: false; an empty week is members: []. No
                                                           spelling ever enters the course board, goal, streak or crown, and the default answer is unchanged.
PUT  /api/admin/family {goal}                              admin: the family's XP target per week (50–10,000; default 500) → the board | 400 invalid_goal
GET  /api/admin/listen                                     admin: Admin → Listen check { quality (below),
                                                           strata: [{key, track, kind word|short|sentence|text, speed normal|slow, clips, heard, bad,
                                                           upper (95 % bound or null), mayBeBad}], queue: {waiting, again, fixed, waitingClips[≤50]: {file, url, track, speed, text, reason, note, heardAt}},
                                                           heard, next: {file, url, track, speed, text, kind, rerendered, again} | null }
GET  /api/admin/listen/quality                             admin: the Audio quality numbers { groups: [{group words|sentences, rows: [{track, clips, heard,
                                                           bad, upper, redone}]}], fixing: {again, waiting, pronunciation, fixed}, check: {at, clips, flagged,
                                                           explained} | null } (lib/quality.js; computed per request)
POST /api/admin/listen {file, verdict: ok|bad, reason?, note?}   admin: one verdict on a live playable clip (reason: babble|cut-off|wrong-word|
                                                           wrong-pronunciation|other, only with bad; note ≤ 300) → the new state | 404 not_found |
                                                           400 invalid_verdict / invalid_reason / invalid_note
GET  /api/admin/rerecord?files=a.mp3,b.mp3                admin: "Record again" requests about those clips (≤ 10 files; without: the latest 50), newest
                                                           first: [{ id, author, track, speed, text, oldFile, newFile, oldUrl, newUrl, flagsOld,
                                                           flagsNew, status making|review|keeping|kept|dropping|dropped|failed, reason, commit,
                                                           reportExercise, createdAt, finishedAt }]
POST /api/admin/rerecord {file, reportExercise?}            admin: a new take of a clip the app plays now (ops/rerecord.js; the content job makes it)
                                                           → 201 { rerecord } | 404 clip_not_found | 409 already_open (one open request per clip)
POST /api/admin/rerecord/:id/keep · /:id/drop {heardOk?}    admin: Keep new / Keep old (and *Neither — try again*: a drop), only in review → { rerecord }
                                                           (keeping / dropping; with the e2e stub runner kept / dropped at once) | 404 not_found |
                                                           409 not_in_review. `heardOk: true` (Keep old from the Listen check's fix queue) also
                                                           records an OK verdict on the old file
GET  /api/admin/audio-sample                               admin: Listen check → Before release { sample: null | { name, about, voted, totals {new, old,
                                                           neither}, rows: [{ id, track, speed, text, why, oldUrl, newUrl, flagsOld, flagsNew, vote,
                                                           note }] } } — the spool's status/audio-sample.json; rows whose two files are on disk
POST /api/admin/audio-sample/:rowId {vote: new|old|neither, note?}   admin: this admin's choice for the row (again: replaced; note ≤ 300) → the new state |
                                                           404 not_found | 400 invalid_vote / invalid_note
GET  /api/admin/voices                                     read-only: per track {voice, licence, licenceAssessment, lengthScale, slowLengthScale, sample{text,url},
                                                           dialogue{voice, speakerName, licence, licenceAssessment, sample}}
POST /api/admin/preview/attempt {exerciseId, answer}       admin: grades any loaded exercise (a preview pack too) like an attempt, returns the result
                                                           (+ preview: true); stores nothing (Admin → Levels → Preview)
```

`/audio/<track>/<16 hex>.mp3` and `/audio/spelling/<revision>/<track>/<16 hex>.mp3` are the only files served from
`audio/` (`audio/mpeg`, `Accept-Ranges`, clips `immutable` for a year). Everything else under
`/audio`, notably `manifest.json`, is 404: it maps text to files and would reveal listening answers. A course clip's name
is a hash of its text and the public voice settings, so it hides nothing; a spelling bank's store clips are named with a
per-installation secret (`ANZO_SPELLING_AUDIO_SECRET`, `server/src/audio/store.js`), so a URL cannot be matched to a
guessed word. A bank published before the stores existed keeps its old root clip names, and rounds pinned to it keep
resolving them; re-importing the bank publishes a new revision with sealed names.

Spelling answers never leave the server before they are earned: `summary`, `runs` and the state of a round carry no
word, example sentence, queue or remaining card list, only opaque clip URLs and a `promptId` that names one *occurrence*
in a round rather than the word — the delayed retry of a missed word comes back under a new `promptId` (its audio is the
same clip), so a client always sends back the `promptId` it was given and never a card id, a word or a position. A
`promptId` is opaque: it is stable for the run and cannot be derived from the word.
An open run's card text is pinned at start, so later bank edits do not change its prompts or grading; the API still exposes
only that run's clips.

**Explanations (`current.clue`).** The one text an unanswered prompt carries besides its clip URLs is the card's own
explanation: `current.clue` is a string, or `null` when that card has none, and the field is always present (a client that
does not know it ignores it; an older server omits it, which a client reads as `null`). It is the text a *validator* has
released, so it names the meaning without ever containing the word or its stem, and it is a deliberate exception to the
"answers never leave the server" rule above: an unclear recording must not force a failing attempt that resets a schedule.
The clue is **pinned into the run** like the card text: the round keeps the text it was started with, even when the bank is
imported again with a new text for that word (a new round pins the new one), and a run from before the column — or with a
legacy pin that has no clue — answers `null`. It is text and nothing else: it changes no grade, no points, no schedule, no
`differences`, no `segments` and no `promptId`, there is no `usedHint` flag, and it appears only on the *current* prompt of
an open round — never ahead of the queue, never in `summary`, in a verdict, in `result` or after the round ended.
An answer the child typed is graded the moment it arrives, so its own response may name that word;
each prompt occurrence is answered once, and a retry is a new prompt even when the child repeats the same wrong text. A
replayed attempt returns its stored verdict without advancing the current retry. Spelling grading trims surrounding whitespace,
drops one trailing run of sentence-final marks (`.`, `?`, `!`, `…`) and trims again, reads every kind of apostrophe (`’ ‘ ʼ `` ` `` ´`) as `'`, then compares exactly: case, leading or
internal punctuation, internal whitespace and Unicode composition all count. An answer whose trimmed
text is longer than 5000 characters or contains an unpaired UTF-16 surrogate is `invalid_answer`; the API rejects
malformed text it cannot faithfully replay. The bank parser refuses a word longer than that before rendering.

A wrong attempt also carries `segments`: the same answer and the expected spelling aligned as a shortest edit script
with one neighbouring transposition allowed (Optimal String Alignment), so `Huas` is one swapped pair instead of two
replacements. Each segment is exactly `{kind, a: [start, end], b: [start, end]}`: `a` is a span of the answer, `b` a span
of the expected spelling, both zero-based, half-open and counted in code points of the two emitted strings (an emoji is
one position, a base letter plus a combining mark is two). `kind` is `extra` (something in the answer with an empty `b`
span), `missing` (something of the expected form with an empty `a` span), `swap` (exactly one transposed pair) or
`replace` (both spans non-empty, also when they differ in length; two adjacent changes are one block). The segments
ascend, never overlap and never merge across a matched character; the text between them is equal on both sides. A
correct attempt answers `segments: []`; an attempt whose expected spelling cannot be resolved, or whose pair exceeds the
alignment budget (`(m+1)×(n+1) > 16384` cells), answers `segments: null` and is still graded exactly as before.
`differences` and `firstDifference` keep their old position-by-position meaning and are neither derived from the
segments nor replaced by them (for `Strasse` against `Straße` they are `[4, 5, 6]`, the segments one `replace`
`a: [4, 6]`, `b: [4, 5]`). The alignment is an explanation after the verdict: it is never part of a prompt, of the
`correct` flag, of the schedule or of the replay key.

```json
{
  "attemptId": 12,
  "promptId": "example-occurrence",
  "firstAttempt": true,
  "correct": false,
  "answer": "Strasse",
  "expected": "Straße",
  "firstDifference": 4,
  "differences": [4, 5, 6],
  "segments": [{"kind":"replace","a":[4,6],"b":[4,5]}],
  "strength": 1,
  "dueDay": "2026-12-13",
  "replayed": false
}
```

`stats` = `{ xp, streak, streakBest, lastActiveDate, activeToday }`. `streak` is the
*effective* streak: 0 if the last lesson was before yesterday (Amsterdam date).

Preview packs (manifest `status: "preview"`): `GET /api/content/tracks` shows their row to a learner as `roadmap` (without progress),
to the admin as `preview`; `GET /api/content/packs/:id` is 404 for a learner; lessons of a preview pack are 404 for attempts and
completion. The admin gets every pack in the course's meaning language (`native` of its track).

Answer shapes: `reading`, `dialogue`, `listening` → the option text, or `"true" | "false" | "not_given"` (result `correctAnswer`);
B2: `gap_sentence` → one bank token per gap (result `gaps: [{ correct, answer: token }]`); `open_cloze`, `word_form` → as
`cloze` (a `word_form` gap may carry `note: 'form'`); `transform` → the words typed into the gap (result `correctAnswer`: the first
authored answer); a `match_texts` question → a paragraph number per statement (result `statements: [{ correct, answer: label }]`);
`complete` → the typed words. Public: `gap_sentence` `{ textId, parts (the text, a removed sentence = [{ gap: n }]), bank: [{ id:
token, text }] }`; `transform` `{ from, key, before, after, native? }` (`native`: the sentence's meaning in the learner's language, shown after checking); `word_form` gaps `{ kind, stem }`; `match_texts` `{ labels,
statements: [{ id, statement }] }`; `complete` `{ statement }`; pack rows, paths and packs of a branch carry `branch: true, after`.
`order_paragraphs` → the parts' ids in order — opaque per exercise (`orderToken(exerciseId, segmentId)`), never the segment ids,
which run in reading order (result `correctOrder`, the same tokens); `cloze` → one string per gap (result `gaps: [{correct,
answer, note?}]`, correct when all are; typed gaps follow the typed rules, a word bank compares case-insensitively). Answer shapes: `multiple_choice`, `listen_choose` → option text (native options as shown, i.e. in the user's native language); `match_pairs` → `{ mistakes: n }`
(matched client-side, correct iff 0); `build_sentence` → token array (the tiles joined with spaces must equal the answer or an
`acceptAlso`, compared as words: tiles carry no punctuation or sentence-start capital, and tiles from an older pack still grade); public `end`: the
sentence's final mark (`.`, ` !` with the French space, null after an abbreviation), shown after the built sentence; `fill_blank`, `listen_type` → string.

Typed answers (`grading.js`): case, extra spaces and a final `.?!` never matter; curly apostrophes = `'`; the space before
`? ! : ;` is optional (also U+00A0 / U+202F); `œ`/`æ` = `oe`/`ae`; a hyphen may be typed as a space or left out; French: a
missing accent is correct with note `accents`; dictation also accepts digits for number words (English 0–100, French 0–100
incl. *vingt et un*, *une*), a one-edit typo in a word of 5+ letters and a French agreement ending that is not heard
(*allé/allée*, *amusé/amusés*, *fier/fière*) — both with note `spelling`. Dutch: a missing accent (*één, café, ideeën,
België*) is correct with note `accents`; digits are number words 0–1000 (*21* = *eenentwintig*, *één* = 1) when the answer or
the typed text has a digit. English (typed fill-ins, clozes and dictation): a contraction may be written out (*haven't* =
*have not*, *can't* = *cannot*; not *'s* / *'d*, which are ambiguous), the British *-t* past and the *-ed* one are both right
(*learnt/learned, spilt/spilled* …, `ENGLISH_PAST_T`), *-ize* for *-ise* (stem of 3+ letters: *realize*, not *sise*), the
American single *-l-* (*canceled, traveling*, `ENGLISH_LL`), and a space may be typed as a hyphen (*well-made* for
*well made*). A build answer must use exactly the given tiles; its word order is compared without case and
punctuation (`orderKey`), so a fronted alternative (*Om negen uur begint de les.*) is graded like the target. An attempt's
response carries `alsoNL: [{ target, nl }]` for items with a Netherlands form (the client shows "In the Netherlands: …").

Public pack lessons carry `extra: true` for an optional extra lesson (*Extra oefening*). Public texts (`units[].texts[]`): `{ id, kind, title, level, speakers?, paragraphs: [[{id, target, native, audio, audioSlow}]] |
turns: [{…, speaker}], glossary: [words], meanings: {tokenKey: meaning} }` (B turns carry the dialogue voice's clips; known
limitation: a listening exercise's transcript, and the words of a cloze's gaps, can be read off the pack's texts — the same lesson shows the
whole text before its cloze). Text exercises: `{textId, question: {id, type, question?|
statement?, paragraph?, options?}}` (no answer), `order_paragraphs` `{textId, unit, bank: [{id, text}]}` (shuffled), `cloze`
`{textId, parts: [{id, paragraph, speaker?, parts: [string | {gap}]}], gaps: [{kind, hint?}], options}`. Public pack extras: `wordAudio` `{ token: url }` (every visible target-language word + whole vocabulary
phrases, for tap-to-hear), `units[].vocabulary[]` / `sentences[]` as `{ id, audio, audioSlow }` (no text),
MC `audio`/`audioSlow` when the question is target language, listen exercises only `audio`/`audioSlow`.
