-- 033_show_clue_default: "Tipp immer anzeigen" becomes the default for every account.
-- 032 gave show_clue a column default of 0; this sets existing accounts to 1. New accounts get 1 from the code
-- (lib/users.js, ROW_DEFAULTS) because SQLite cannot change a column's DEFAULT in place. The setting stays per account
-- switchable in Settings (PATCH /api/auth/me {showClue:false}), and the CHECK (show_clue IN (0,1)) remains.
UPDATE users SET show_clue = 1;
