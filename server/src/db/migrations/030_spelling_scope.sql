-- 030_spelling_scope: which spelling cards one account may be offered. The admin stores an explicit selection per
-- account, as JSON arrays on the account itself; NULL means unrestricted and an empty array an explicit selection of
-- nothing. Both columns are NULL on every existing row, so no UPDATE, rebuild or index is needed. The elements are
-- validated in the admin write path (server/src/lib/users.js), not by the database; the CHECK only keeps a row from
-- holding something that is not a JSON array.
ALTER TABLE users ADD COLUMN spelling_categories TEXT DEFAULT NULL
  CHECK (CASE WHEN spelling_categories IS NULL THEN 1
              WHEN json_valid(spelling_categories) THEN json_type(spelling_categories) = 'array'
              ELSE 0 END);
ALTER TABLE users ADD COLUMN spelling_focus_card_ids TEXT DEFAULT NULL
  CHECK (CASE WHEN spelling_focus_card_ids IS NULL THEN 1
              WHEN json_valid(spelling_focus_card_ids) THEN json_type(spelling_focus_card_ids) = 'array'
              ELSE 0 END);
