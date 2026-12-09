-- 029_spelling_prompt_secret: a private per-run key for prompt-occurrence ids. A prompt id must not be derivable from
-- the word: the client knows the run, the card's language and a fresh prompt's occurrence, so an unkeyed digest of the
-- word would let it try candidate spellings offline. The key is never sent to the client and is backed up with the run.
ALTER TABLE spelling_runs ADD COLUMN prompt_secret TEXT;

-- Every existing run gets a fresh key, so its prompts stay playable under ids no client can recompute.
UPDATE spelling_runs SET prompt_secret = lower(hex(randomblob(32)));
