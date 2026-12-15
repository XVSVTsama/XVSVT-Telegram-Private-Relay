-- Owner Web App: recorded messages, custom groups, read markers.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guest INTEGER NOT NULL,
  direction TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT,
  file_id TEXT,
  guest_message_id INTEGER,
  owner_message_id INTEGER,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_guest ON messages(guest, id);
CREATE INDEX IF NOT EXISTS messages_created ON messages(created);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  icon TEXT,
  color TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL,
  guest INTEGER NOT NULL,
  PRIMARY KEY (group_id, guest)
);
CREATE INDEX IF NOT EXISTS group_members_guest ON group_members(guest);

CREATE TABLE IF NOT EXISTS read_markers (
  guest INTEGER PRIMARY KEY,
  last_read_id INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE state ADD COLUMN notification_message_id INTEGER;
