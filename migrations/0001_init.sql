CREATE TABLE IF NOT EXISTS state (
  id INTEGER PRIMARY KEY,
  active_guest INTEGER
);
INSERT OR IGNORE INTO state(id, active_guest) VALUES(1, NULL);

CREATE TABLE IF NOT EXISTS guests (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT,
  last_seen INTEGER NOT NULL,
  last_message INTEGER
);

CREATE TABLE IF NOT EXISTS links (
  ref INTEGER NOT NULL UNIQUE,
  guest INTEGER NOT NULL,
  original INTEGER NOT NULL,
  created INTEGER NOT NULL,
  UNIQUE(guest, original)
);
CREATE INDEX IF NOT EXISTS links_date ON links(created);
CREATE INDEX IF NOT EXISTS links_guest_created ON links(guest, created DESC, ref DESC);
CREATE INDEX IF NOT EXISTS guests_last_seen ON guests(last_seen DESC, id DESC);

CREATE TABLE IF NOT EXISTS blocked (
  guest INTEGER PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS processed_updates_date ON processed_updates(created);
