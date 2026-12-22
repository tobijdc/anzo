-- 032_show_clue: the spelling round's hint starts expanded for an account that chose so in Settings
-- ("Always show the hint"). Per account and default off: without the setting every card starts folded, as before.
ALTER TABLE users ADD COLUMN show_clue INTEGER NOT NULL DEFAULT 0 CHECK (show_clue IN (0, 1));
