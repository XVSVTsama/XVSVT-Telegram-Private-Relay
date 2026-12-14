'use strict';
const { DatabaseSync } = require('node:sqlite');

/** Synchronous SQLite persistence for the self-hosted Node runtime. */
function openNodeStore(file) {
  const db = new DatabaseSync(file);
  db.exec(
    'PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;' +
    'CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, owner INTEGER, invite TEXT, expires INTEGER, offset INTEGER DEFAULT 0);' +
    'INSERT OR IGNORE INTO state(id) VALUES(1);' +
    'CREATE TABLE IF NOT EXISTS routes (ref INTEGER PRIMARY KEY, guest INTEGER, original INTEGER, created INTEGER);' +
    'CREATE INDEX IF NOT EXISTS routes_date ON routes(created);' +
    'CREATE TABLE IF NOT EXISTS links (ref INTEGER NOT NULL UNIQUE, guest INTEGER NOT NULL, original INTEGER NOT NULL, created INTEGER NOT NULL, UNIQUE(guest,original));' +
    'CREATE INDEX IF NOT EXISTS links_date ON links(created);' +
    'CREATE INDEX IF NOT EXISTS links_guest_created ON links(guest, created DESC, ref DESC);' +
    'DROP INDEX IF EXISTS links_guest;' +
    'CREATE TABLE IF NOT EXISTS blocked (guest INTEGER PRIMARY KEY);' +
    'CREATE TABLE IF NOT EXISTS guests (id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT, last_seen INTEGER NOT NULL, last_message INTEGER);' +
    'CREATE INDEX IF NOT EXISTS guests_last_seen ON guests(last_seen DESC, id DESC);',
  );
  const guestColumns = db.prepare('PRAGMA table_info(guests)').all();
  if (!guestColumns.some(column => column.name === 'last_message')) {
    db.exec('ALTER TABLE guests ADD COLUMN last_message INTEGER');
  }
  const stateColumns = db.prepare('PRAGMA table_info(state)').all();
  if (!stateColumns.some(column => column.name === 'active_guest')) {
    db.exec('ALTER TABLE state ADD COLUMN active_guest INTEGER');
  }
  // Legacy backfill only while pre-links routes remain; scanning every link
  // on each startup would also resurrect guests already expired by last_seen.
  if (db.prepare('SELECT 1 FROM routes LIMIT 1').get()) {
    db.exec(
      "INSERT OR IGNORE INTO guests(id,name,last_seen) SELECT guest,'访客 ' || guest,MAX(created) " +
      'FROM (SELECT guest,created FROM routes UNION ALL SELECT guest,created FROM links) GROUP BY guest',
    );
  }

  const sql = query => db.prepare(query);
  const statements = {
    state: sql('SELECT owner, offset, expires, active_guest FROM state WHERE id=1'),
    setActive: sql('UPDATE state SET active_guest=? WHERE id=1'),
    advance: sql('UPDATE state SET offset=? WHERE id=1'),
    createInvite: sql('UPDATE state SET invite=?, expires=? WHERE id=1 AND owner IS NULL'),
    claim: sql('UPDATE state SET owner=?, invite=NULL, expires=NULL WHERE id=1 AND owner IS NULL AND invite=? AND expires>?'),
    legacy: sql('SELECT guest, original, EXISTS(SELECT 1 FROM blocked WHERE guest=routes.guest) AS blocked FROM routes WHERE ref=? AND created>?'),
    route: sql('SELECT guest, original, EXISTS(SELECT 1 FROM blocked WHERE guest=links.guest) AS blocked FROM links WHERE ref=? AND created>?'),
    reverse: sql('SELECT ref FROM links WHERE guest=? AND original=? AND created>?'),
    latest: sql('SELECT ref FROM (SELECT ref,created FROM links WHERE guest=? AND created>? UNION ALL SELECT ref,created FROM routes WHERE guest=? AND created>?) ORDER BY created DESC, ref DESC LIMIT 1'),
    knownGuest: sql('SELECT 1 AS found FROM guests WHERE id=? AND last_seen>? AND NOT EXISTS (SELECT 1 FROM blocked WHERE guest=guests.id)'),
    guests: sql('SELECT id,name,username FROM guests WHERE last_seen>? AND NOT EXISTS (SELECT 1 FROM blocked WHERE guest=guests.id) ORDER BY last_seen DESC,id DESC LIMIT 8'),
    guestState: sql('SELECT last_message FROM guests WHERE id=? AND last_seen>? AND NOT EXISTS (SELECT 1 FROM blocked WHERE guest=guests.id)'),
    saveGuest: sql('INSERT INTO guests(id,name,username,last_seen,last_message) SELECT ?,?,?,?,NULL WHERE NOT EXISTS (SELECT 1 FROM blocked WHERE guest=?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, username=excluded.username, last_seen=excluded.last_seen'),
    touchGuestMessage: sql('UPDATE guests SET last_message=? WHERE id=?'),
    saveLink: sql('INSERT OR REPLACE INTO links (ref,guest,original,created) VALUES (?,?,?,?)'),
    purgeRoutes: sql('DELETE FROM routes WHERE created<=?'),
    purgeLinks: sql('DELETE FROM links WHERE created<=?'),
    purgeGuests: sql('DELETE FROM guests WHERE last_seen<=?'),
    clearStaleActive: sql('UPDATE state SET active_guest=NULL WHERE active_guest IS NOT NULL AND (NOT EXISTS (SELECT 1 FROM guests WHERE guests.id=state.active_guest AND guests.last_seen>?) OR EXISTS (SELECT 1 FROM blocked WHERE guest=state.active_guest))'),
    clearBlockedActive: sql('UPDATE state SET active_guest=NULL WHERE active_guest=?'),
    block: sql('INSERT OR IGNORE INTO blocked VALUES(?)'),
    unblock: sql('DELETE FROM blocked WHERE guest=?'),
  };

  const store = {
    async getState() { return statements.state.get(); },
    getStateSync() { return statements.state.get(); },
    async createInvite(digest, expires) { return statements.createInvite.run(digest, expires).changes > 0; },
    createInviteSync(digest, expires) { return statements.createInvite.run(digest, expires).changes > 0; },
    async claimInvite(id, digest, now) { return statements.claim.run(id, digest, now).changes > 0; },
    async setActive(id) { statements.setActive.run(id); },
    async saveGuest(id, name, username, now) { return statements.saveGuest.run(id, name, username, now, id).changes > 0; },
    async block(id) {
      statements.block.run(id);
      statements.clearBlockedActive.run(id);
    },
    async unblock(id) { return statements.unblock.run(id).changes; },
    async knownGuest(id, cutoff) { return !!statements.knownGuest.get(id, cutoff); },
    async guestState(id, cutoff) { return statements.guestState.get(id, cutoff) || null; },
    async listGuests(cutoff) { return statements.guests.all(cutoff); },
    async findRoute(ref, cutoff) {
      return statements.route.get(ref, cutoff) || statements.legacy.get(ref, cutoff) || null;
    },
    async findReverse(guest, original, cutoff) { return statements.reverse.get(guest, original, cutoff) || null; },
    async latestRef(guest, cutoff) { return statements.latest.get(guest, cutoff, guest, cutoff) || null; },
    async cleanup(cutoff) {
      statements.purgeRoutes.run(cutoff);
      statements.purgeLinks.run(cutoff);
      statements.purgeGuests.run(cutoff);
      statements.clearStaleActive.run(cutoff);
    },
    // Polling redelivery is governed by the offset, so claiming is just the
    // duplicate check; the offset advances only in commitUpdate.
    async beginUpdate(updateId) {
      const state = statements.state.get();
      return updateId < state.offset ? null : state;
    },
    async releaseUpdate() {},
    async commitUpdate(updateId, result, now) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (result?.mapping) statements.saveLink.run(...result.mapping, now);
        if (result && 'active' in result) statements.setActive.run(result.active);
        if (result?.touch) statements.touchGuestMessage.run(...result.touch);
        statements.advance.run(updateId + 1);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close() { db.close(); },
  };
  return store;
}

module.exports = { openNodeStore };
