-- Indexes for guest listing/cleanup and latest-link lookup; links_guest is
-- redundant with the UNIQUE(guest, original) index. The verification table
-- is created here too for databases where 0002 was recorded without it.
CREATE INDEX IF NOT EXISTS guests_last_seen ON guests(last_seen DESC, id DESC);
CREATE INDEX IF NOT EXISTS links_guest_created ON links(guest, created DESC, ref DESC);
DROP INDEX IF EXISTS links_guest;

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
