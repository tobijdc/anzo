# Spelling word banks

Anzo ships **no spelling bank**: `content/spelling/` holds this description only. A bank is one CSV file the operator
writes and keeps; the import command makes it live for the family's spelling rounds.

## Keep the file outside the checkout

The bank is the family's own material, not part of this repository: keep it where a `git pull` cannot touch it and back it
up separately, next to the other things git does not hold (for example `$HOME/anzo-banks/de-at.csv`). An installation runs
the import from `/opt/anzo` with that file as its argument. A bank inside the checkout would be replaced or lost on an
update, and it is not covered by the repository's licence.

## The columns

The first line is exactly this header, in this order:

```csv
language,word,example_sentence,category
```

- `language` is the row's language tag. The importer serves **`de-AT`** only (German spelling, the voice of
  `content/voices.json`'s `de` track); any other tag is an error naming the line.
- `word` is the word the child spells: **one word per row, without whitespace**. It must fit a spelling answer
  (`server/src/limits.js`).
- `example_sentence` is the sentence the round reads out; it is the **only column that may be empty**. A sentence that
  names the word helps ("Der Apfel ist rot.").
- `category` is a non-empty label (*Nomen*, *Verb*, *Klasse 1*, …). It is stored exactly as written — case, spacing inside
  the label and Unicode composition included — and it is what the admin's spelling-grade choice offers per account.

Every row is trimmed, and `word` and `example_sentence` are also normalised to NFC (so `a` plus a combining accent and
`ä` are the same word). Each `(language, word)` pair must be unique after that; **case is significant**, so `Apfel` and
`apfel` are two different cards.

## Quoting

The file is ordinary CSV (RFC 4180), UTF-8, with a comma between the columns and a line break between the rows (LF or
CRLF; one leading byte-order mark is allowed):

- A field that contains a comma, a line break or a `"` is wrapped in double quotes:
  `de-AT,"Straße, die",,Nomen`.
- Inside that quoted field, a `"` is written twice: `de-AT,Das "ß",Ein "ß" ist ein Buchstabe.,Nomen`.
- A quoted field may contain a line break; it belongs to that row's field, not to a new row.

Anything else is reported as `line N: field: reason` before anything is written: an empty `word` or `category`, a word
with whitespace, a duplicate pair, an unsupported language tag or malformed quotes. A bank with one error changes nothing.

## The file is the complete bank

An import makes the file the whole bank: every row in it is a card, and a word the file no longer names is **archived,
never deleted** — its progress stays, and putting the word back restores the same card. Row order does not matter, and
importing the same file again changes nothing.

How a bank is imported, what `--dry-run` reports and how its audio is published:
[docs/operator-guide.md → Audio](../../docs/operator-guide.md#audio).

## Explanations for a round (the clue file)

A card may carry one short explanation the round can show on request. The texts are **not** in the CSV: they live in a
separate JSONL sidecar the operator writes, one line per card, joined by the trimmed, case-sensitive word (never by row
number):

```json
{"word":"scharf","clue":"So schmeckt eine Chili."}
```

A clue is not a language test. It has 8–160 code points, must not spell the word out (no part of it, no stem, no
letter-count, beginning/end or rhyme hint), and must not repeat another card's text.
`npm run spelling:clues:check -- <bank.csv> <draft.jsonl>` checks both files together, reports every finding as
`clues line 226: clue: target_leak: …` and prints warnings (`partial_match`, `notable_subword`, `case_pair`) below
without blocking. It writes nothing; exit 0 only when there is no error.

### The local review and its release check

`node scripts/spelling/review-clues.js <bank.csv> <draft.jsonl> --out <new-dir>` validates both files and writes **only**
two files into a new (or empty) directory; the sidecar is never touched:

- `snapshot.json` — `{version: 1, digest, rows: [{language, word, category, exampleSentence, clue, rowHash}], warnings}`
  in bank order, holding canonical parsed fields only. `rowHash` is
  `sha256(JSON.stringify([language, word, category, exampleSentence || null, clue]))`; `digest` is the SHA-256 over the
  sorted row hashes. A changed word, category, sentence or displayed clue is a new hash, a pure reordering of the rows is
  not. Warnings are display help and are never hashed.
- `review.html` — one self-contained page. The snapshot travels embedded as JSON, the page reads it as text, requests
  nothing (no network, no CDN, no audio) and keeps 50 rows in the DOM at a time. Per row: `offen`, `freigegeben` or
  `überarbeiten` plus a note (300 characters), keyed by `rowHash`; search, class/status/warning filters, "next open row",
  a JSON export of the current state as `clue-review-<digest>.json`, "Stand laden" for a saved state and "Vorigen Stand
  übernehmen" for an earlier draft (only identical row hashes carry over, in both cases). With a Lavish
  wrapper present it only queues a choice prompt with the digest and the counts — it sends nothing by itself.

The export is `{version: 1, digest, approved: [rowHash…], flagged: [{rowHash, language, word, category, clue, note}]}`; a
row in neither list is open. `--verify <export.json>` re-reads the bank and the sidecar and exits 0 only when the schema
is exactly that of version 1, the digest is current, every current row hash appears exactly once in `approved`, no
foreign or duplicate hash is listed and `flagged` is empty. Anything else exits 1 with one line per finding
(`stale_review`, `incomplete_review`, `unknown_row`, `duplicate_row`, `flagged_rows`, `invalid_schema`); a usage error
exits 2. The same file is the review input of the later `spelling:import --clues … --review …`, which repeats these
checks on the strings it actually reads.

### Publishing the texts with the bank

Both files are given to the import together — `--clues <sidecar.jsonl> --review <export.json>`, each at most once, never
one without the other. The order is: check, review, verify, dry run, import.

```bash
B="$HOME/anzo-banks/de-at-klasse1-6.csv"; C="$HOME/anzo-banks/clues-de.jsonl"; R="$HOME/anzo-banks/clues-de.review.json"
node scripts/spelling/review-clues.js "$B" "$C" --verify "$R"
npm run spelling:import -- "$B" --clues "$C" --review "$R" --dry-run
npm run spelling:import -- "$B" --clues "$C" --review "$R"
```

- Both files are read **once**, strictly as UTF-8 (a broken byte is an error, never a replacement character), and validated before the
  command reads a configuration file, opens or creates a database or changes privileges. Every CSV row needs exactly one
  valid, approved text: a missing, unknown, duplicate or leaking text, a spelling hint, a flagged row, a stale digest or
  an incomplete approval ends the command with exit 1 and a line per finding, before any audio and before any write. A
  usage error (half the pair, a repeated option, an unknown option, a flag where a path belongs) exits 2.
- The texts are stored with the cards in `spelling_cards.clue`. **They are not audio:** the bank revision is computed
  from card id, word, example sentence, category and the clips they resolve to, never from a text. A pure text change is
  an update of the same live row — same revision, same store, same MP3s, same URLs, no synthesis. Only a changed word,
  sentence, category, voice or override moves the revision and needs clips.
- `--dry-run` adds the `clues:` line (`N/M card(s), X new or changed`), the review digest and, instead of the rendered
  clip list alone, whether a new audio revision would be needed: `audio revision: unchanged` plus `clips to render: 0`
  means the import would only write texts. An unchanged revision with missing or defective clips is reported as clips
  that would be rendered/repaired.
- Once **any** live card carries a text, an import without the pair is refused with
  `clues_required: live bank has clues; supply --clues and --review` — also as a dry run, and before anything is staged.
  A CSV-only run never drops, keeps or mixes the live texts, and there is no flag that removes them.
- A word the file no longer names keeps its last text on the archived row; when the same word is published again it gets
  the newly released text. A changed spelling is a new card id and two rows, as before.
- On an installation the texts travel on stdin inside the reserved envelope `ANZO-SPELLING-IMPORT/1` and one JSON object
  `{csvText, cluesText, reviewText}`; the sudoers rule keeps its two argument lists (`--stdin`, `--stdin --dry-run`), no
  path and no text ever appears in an argument, and a broken envelope is refused instead of being read as CSV.
- A dry run never migrates: a scratch database whose tables predate `spelling_cards.clue` stops with a message and wants
  the migration applied first (an installation gets it when the service starts).

## Categories and what a learner practises

A bank is shared: every account practises the same cards unless an adult limits it. In *Admin → Users* each account has a
**Spelling practice** section listing the labels the live bank carries, with how many live words each holds; the admin
ticks the ones that account may practise (or leaves it at *All grades*). A ticked set is a selection: a new round draws only
from those labels, and an account with nothing ticked can start no new round — it never falls back to the whole bank.

**Seed accounts:** an account in `config/seed.local.json` may set `"spellingCategories": ["Klasse 1", "Klasse 2"]` (exact
CSV labels, the same bounds as *Admin → Users*: at most 128 distinct non-empty labels and at most 16 KiB of JSON; `null` or
omitted means unrestricted) and `"showClue": false` (boolean, default `true`). Seeding writes the account row's
`spelling_categories` and `show_clue` columns; it never changes existing accounts and does not check the labels against the
live bank — an unknown label stays stored like an admin choice and starts counting when the bank publishes it.

Labels are matched exactly, so **renaming one in the CSV is a new label**: words the file publishes under a new name join
only the accounts that choose it (or that have no restriction), while an account that still selects the old name keeps that
choice, marked as having no words left, until the admin changes it. Nothing is inferred from word overlap, and an import
never changes a learner's saved choices. To repair an account, tick the new label and untick the old one in
*Admin → Users*; saving with the old label still ticked is accepted too — only a newly ticked label must exist in the bank
— but, if no other words match the selection, the account has nothing to practise until the old label is replaced. A word
that comes back into a selection keeps its old schedule: it is due again or still waits, and it is never treated as a new
word. A round that is already open finishes with the words it started with, whatever the selection becomes; the new
selection applies to the next round.

A second, independent list narrows the same account to **focus words**: in the same section the admin searches the live
bank by part of a word and ticks individual words. A round then offers the *intersection*: only focus words that are also
in the selected categories. Focus never widens the grades and the grades never widen focus, so a focused word outside the
selected categories is marked in the form and is still not practised. The form previews the sum of the selected live
categories and, when focus is active, splits the chosen focus words into matching, outside and no-longer-listed; an empty
intersection of two non-empty lists warns that the account cannot start a new round without changing the stored choice by
itself. The list is bounded (128 words), and it is stored as
stable card ids — `spellingCardId({ locale, word })` from `server/src/spelling/cards.js`, the first 16 hex characters of
`sha1(locale NUL NFC(word))`, the same id the importer uses — not as row numbers, so a new example sentence or a new
category keeps the entry while a corrected spelling is a different word. A focused word that the bank no longer has stays
selected and saveable (marked as no longer in the list); it becomes practicable again by itself when the same language and
word are published again, with its old schedule. Nothing falls back to the wider bank while a focus list is set: a list
that matches no live word means the account can start no new round.

Because a category label can itself be a word being practised, learner responses carry only counts of the selected grades
and focus words, never labels, words or card ids. The account's selection lives on the account row; the CSV, the importer
and the audio stores are unchanged by it.

**Learner packages (Anzeige-Metadaten).** In addition to the admin release and focus list, a learner may restrict their
own practice to a set of *packages* (`GET /api/spelling/packs`, `PUT /api/spelling/packs/selection`). The packages are
fixed display metadata in server code (`server/src/spelling/packs.js`): six opaque keys, each with fixed `titleKey`s
(`spelling.pack.<key>`) and a list of exact CSV labels (default `Klasse 1`…`Klasse 6`, order 1..6). An optional local
file `config/spelling-levels.local.json` may override only `labels` and `order` of those known keys; unknown keys,
wrong types or duplicate/overlapping labels make the catalog defective (503 `packs_unavailable`), never a silent
fallback. **The CSV categories remain the authority**: package labels are matched byte for byte against the card's
`category`, labels outside every package count only in the unrestricted mode, and the own choice is only a third
intersection on top of the admin release and focus list — it never widens either and an empty/unknown resolution
matches nothing, never the whole bank. Learner responses expose only titleKey constants, numbers, the mode and an
opaque version: no CSV labels, words, card ids or pins. In the interface a learner opens *Choose grades* on the
spelling start screen and confirms a draft with *Apply*: *All my grades* follows later releases, *Only these grades*
keeps a fixed key list, a package with no words stays listed as having none and cannot be ticked, and an admin can reset
only the learner's own choice in *Admin → Users*; the learner never sees the CSV labels or the words behind them.
