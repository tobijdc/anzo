-- 027_spelling_goal_snapshot: the daily goal in force when a first attempt was answered. A round that finishes after
-- midnight settles each answer day against the target of that day, not the target chosen by the time it settles.
-- Retry attempts are never awarded, so they keep NULL; rows written before this migration also keep NULL, and settlement
-- falls back to the current goal for them.
ALTER TABLE spelling_attempts ADD COLUMN goal_at_answer INTEGER;
