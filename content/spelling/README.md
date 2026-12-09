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
- `category` is a non-empty label (*Nomen*, *Verb*, …) the round shows.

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
