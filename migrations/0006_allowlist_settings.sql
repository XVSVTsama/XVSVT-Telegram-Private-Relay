-- Guest allowlist (exempt from human verification) and the
-- verification validity period setting (NULL or 0 means permanent).
CREATE TABLE IF NOT EXISTS allowlist (
  guest INTEGER PRIMARY KEY,
  created INTEGER NOT NULL
);

ALTER TABLE state ADD COLUMN verify_ttl_days INTEGER;
