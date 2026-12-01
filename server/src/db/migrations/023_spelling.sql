-- 023_spelling: the spelling mode's own tables. The word bank is a table of card revisions (a corrected spelling is a new
-- card_id; the old row is archived, never deleted), and progress, runs and attempts stay separate from lessons and practice.

CREATE TABLE spelling_cards (
  id               INTEGER PRIMARY KEY,       -- the revision row; archived rows stay for the progress and attempts naming them
  card_id          TEXT    NOT NULL,          -- spellingCardId({ locale, word }), server/src/spelling/cards.js
  locale           TEXT    NOT NULL,
  word             TEXT    NOT NULL,
  example_sentence TEXT,
  category         TEXT    NOT NULL,
  archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at       TEXT    NOT NULL,
  archived_at      TEXT,
  CHECK ((archived = 0 AND archived_at IS NULL) OR (archived = 1 AND archived_at IS NOT NULL))
);
-- One live row per card id; archived revisions of the same id stay, so a later revision never inherits progress silently.
CREATE UNIQUE INDEX spelling_cards_live_card ON spelling_cards (card_id) WHERE archived = 0;
CREATE INDEX spelling_cards_card ON spelling_cards (card_id);
CREATE INDEX spelling_cards_locale_word ON spelling_cards (locale, word);

-- Per child and card: how strong the word is and the Amsterdam calendar day it is next due (dueDay in lib/gamification.js).
CREATE TABLE spelling_progress (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id    TEXT    NOT NULL,
  strength   INTEGER NOT NULL DEFAULT 0 CHECK (strength BETWEEN 0 AND 5),
  due_day    TEXT    NOT NULL,                -- 'YYYY-MM-DD', never an instant
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (user_id, card_id)
);
CREATE INDEX spelling_progress_due ON spelling_progress (user_id, due_day);

-- One row per round: the bank revision or explicit card set it was pinned to; finished_at and outcome stay NULL while open.
CREATE TABLE spelling_runs (
  id            INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bank_revision TEXT,
  card_ids      TEXT,                         -- JSON array of card ids, when the run pinned an explicit card set
  started_at    TEXT    NOT NULL,
  finished_at   TEXT,
  outcome       TEXT CHECK (outcome IN ('completed', 'ended_early')),
  CHECK (bank_revision IS NOT NULL OR card_ids IS NOT NULL),
  CHECK ((finished_at IS NULL AND outcome IS NULL) OR (finished_at IS NOT NULL AND outcome IS NOT NULL)),
  UNIQUE (id, user_id)                        -- parent key of spelling_attempts' (run, user) foreign key
);
CREATE INDEX spelling_runs_user_open ON spelling_runs (user_id) WHERE finished_at IS NULL;
CREATE INDEX spelling_runs_user ON spelling_runs (user_id, started_at);

-- One row per submitted answer. The first attempt of a card in a run alone moves the schedule; the partial unique index
-- makes a replayed or double-submitted first attempt fail instead of counting twice.
CREATE TABLE spelling_attempts (
  id             INTEGER PRIMARY KEY,
  run_id         INTEGER NOT NULL,
  user_id        INTEGER NOT NULL,
  card_id        TEXT    NOT NULL,
  first_attempt  INTEGER NOT NULL CHECK (first_attempt IN (0, 1)),
  submitted_text TEXT    NOT NULL,
  correct        INTEGER NOT NULL CHECK (correct IN (0, 1)),
  submitted_at   TEXT    NOT NULL,
  FOREIGN KEY (run_id, user_id) REFERENCES spelling_runs (id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX spelling_attempts_first ON spelling_attempts (run_id, card_id) WHERE first_attempt = 1;
CREATE INDEX spelling_attempts_run ON spelling_attempts (run_id);
CREATE INDEX spelling_attempts_card ON spelling_attempts (user_id, card_id, submitted_at);
