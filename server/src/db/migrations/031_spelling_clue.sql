-- 031_spelling_clue: the explanation a card may show on request. The text is authored outside the repository (a JSONL
-- sidecar next to the bank CSV), validated and released by the review before an import writes it; the column stores the
-- displayed form the validator produced (NFC, single ASCII spaces) or nothing at all. NULL means "no clue", so every row
-- of an existing bank stays valid and a bank without clues keeps working. The CHECK only repeats the display rules the
-- validator enforces (8 to 160 code points of text, no NUL); it is not the validator and never replaces it.
ALTER TABLE spelling_cards ADD COLUMN clue TEXT DEFAULT NULL
  CHECK (clue IS NULL OR (typeof(clue) = 'text'
    AND length(clue) BETWEEN 8 AND 160 AND instr(clue, char(0)) = 0));
