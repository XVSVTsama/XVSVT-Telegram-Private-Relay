-- Cloudflare Turnstile guest verification.
ALTER TABLE guests ADD COLUMN human_verified_at INTEGER;

CREATE TABLE IF NOT EXISTS turnstile_challenges (
  guest INTEGER PRIMARY KEY,
  challenge_hash TEXT NOT NULL UNIQUE,
  expires INTEGER NOT NULL,
  verified_at INTEGER,
  last_prompt_at INTEGER
);
CREATE INDEX IF NOT EXISTS turnstile_challenges_expiry
  ON turnstile_challenges(expires);
CREATE INDEX IF NOT EXISTS turnstile_challenges_hash
  ON turnstile_challenges(challenge_hash);
