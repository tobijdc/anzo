-- 034_spelling_practice: the learner's own package selection (B1/B2). A nullable JSON array of opaque package keys on
-- the account itself; NULL lifts the own selection (all words allowed by the admin filters) and an empty or malformed
-- array allows nothing. Existing rows, seeds and new accounts start SQL NULL, so there is no backfill and the default
-- stays NULL. The elements are validated/resolved by the server (server/src/spelling/packs.js), not by the database;
-- the CHECK only keeps a row from holding something that is not a JSON array.
ALTER TABLE users ADD COLUMN spelling_practice_pack_ids TEXT DEFAULT NULL
  CHECK (CASE WHEN spelling_practice_pack_ids IS NULL THEN 1
              WHEN json_valid(spelling_practice_pack_ids) THEN json_type(spelling_practice_pack_ids) IS 'array'
              ELSE 0 END);
