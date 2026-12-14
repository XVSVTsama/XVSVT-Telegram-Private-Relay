-- Indexes for guest listing/cleanup and latest-link lookup; links_guest is
-- redundant with the UNIQUE(guest, original) index.
CREATE INDEX IF NOT EXISTS guests_last_seen ON guests(last_seen DESC, id DESC);
CREATE INDEX IF NOT EXISTS links_guest_created ON links(guest, created DESC, ref DESC);
DROP INDEX IF EXISTS links_guest;
