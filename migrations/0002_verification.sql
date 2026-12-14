-- Local arithmetic verification challenges (Node runtime; the Worker uses
-- Turnstile instead and never writes this table).
CREATE TABLE IF NOT EXISTS verification_challenges (
  guest INTEGER PRIMARY KEY,
  answer INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  verified_at INTEGER,
  last_prompt_at INTEGER
);
CREATE INDEX IF NOT EXISTS verification_challenges_expiry
  ON verification_challenges(expires);
