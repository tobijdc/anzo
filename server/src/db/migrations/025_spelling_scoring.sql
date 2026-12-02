-- 025_spelling_scoring: score a due review once, at the moment its first attempt is scheduled, and settle the run's awards
-- when it completes. The word itself is captured at the attempt, because the schedule has moved by the time the run ends.

-- Eligible = a correct first attempt on a card that was already due at that instant. A new card, a not-yet-due card and a
-- retry are never eligible.
ALTER TABLE spelling_attempts ADD COLUMN eligible INTEGER NOT NULL DEFAULT 0 CHECK (eligible IN (0, 1));
-- The Amsterdam day the completion settled this attempt's points on; NULL until awarded. A replay reads these rows.
ALTER TABLE spelling_attempts ADD COLUMN awarded_day TEXT;
-- 1..10 is the daily cap's slot. The unique index below makes an eleventh award for one learner and day impossible.
-- The rank belongs to an awarded row: awarded_day and award_rank are set together or both stay NULL.
ALTER TABLE spelling_attempts ADD COLUMN award_rank INTEGER
  CHECK ((award_rank IS NULL) = (awarded_day IS NULL) AND (award_rank IS NULL OR award_rank BETWEEN 1 AND 10));

-- A spelling-only practice day is distinguishable from a day whose daily goal was reached through course work, so the
-- goal-week badge never counts spelling. Existing rows are course days, hence the default 0.
ALTER TABLE daily_goal_days ADD COLUMN spelling_only INTEGER NOT NULL DEFAULT 0 CHECK (spelling_only IN (0, 1));

-- The SQL-level guard against a double award: one award per learner, card and Monday-Sunday week. The week of an award day
-- is its Monday (date(day, 'weekday 0', '-6 days') is the same Monday for that whole week, including Sunday).
CREATE UNIQUE INDEX spelling_attempts_award_week
  ON spelling_attempts (user_id, card_id, date(awarded_day, 'weekday 0', '-6 days'))
  WHERE awarded_day IS NOT NULL;

-- The SQL-level guard against exceeding the cap: rank 1..10 per learner and day, whatever banks or revisions the rounds used.
CREATE UNIQUE INDEX spelling_attempts_award_day_rank
  ON spelling_attempts (user_id, awarded_day, award_rank)
  WHERE awarded_day IS NOT NULL;
