-- Username to guest ID mapping, refreshed whenever a guest messages
-- the bot, so owner commands can target guests by @username.
CREATE TABLE IF NOT EXISTS usernames (
  username TEXT PRIMARY KEY,
  guest INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usernames_guest ON usernames(guest);

INSERT OR IGNORE INTO usernames(username, guest, updated)
SELECT lower(username), id, last_seen FROM guests WHERE username IS NOT NULL;
