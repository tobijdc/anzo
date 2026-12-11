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
  the label and Unicode composition included — and it is what the admin's spelling-level choice offers per account.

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

## Categories and what a learner practises

A bank is shared: every account practises the same cards unless an adult limits it. In *Admin → Users* each account has a
**Spelling practice** section listing the labels the live bank carries, with how many live words each holds; the admin
ticks the ones that account may practise (or leaves it at *All levels*). A ticked set is a selection: a new round draws only
from those labels, and an account with nothing ticked can start no new round — it never falls back to the whole bank.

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
in the selected categories. Focus never widens the levels and the levels never widen focus, so a focused word outside the
selected categories is marked in the form and is still not practised. The list is bounded (128 words), and it is stored as
stable card ids — `spellingCardId({ locale, word })` from `server/src/spelling/cards.js`, the first 16 hex characters of
`sha1(locale NUL NFC(word))`, the same id the importer uses — not as row numbers, so a new example sentence or a new
category keeps the entry while a corrected spelling is a different word. A focused word that the bank no longer has stays
selected and saveable (marked as no longer in the list); it becomes practicable again by itself when the same language and
word are published again, with its old schedule. Nothing falls back to the wider bank while a focus list is set: a list
that matches no live word means the account can start no new round.

Because a category label can itself be a word being practised, learner responses carry only counts of the selected levels
and focus words, never labels, words or card ids. The account's selection lives on the account row; the CSV, the importer
and the audio stores are unchanged by it.
