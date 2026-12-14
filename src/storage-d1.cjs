'use strict';

/**
 * Cloudflare D1 persistence. Schema lives in migrations/; the owner is
 * supplied by Worker configuration, so there is no invite state.
 */
function openD1Store(db) {
  const first = async (query, ...params) => db.prepare(query).bind(...params).first();
  const all = async (query, ...params) => (await db.prepare(query).bind(...params).all()).results || [];
  const run = async (query, ...params) => db.prepare(query).bind(...params).run();
  const notBlocked = 'NOT EXISTS (SELECT 1 FROM blocked WHERE guest=guests.id)';

  return {
    async getState() {
      const row = await first('SELECT active_guest FROM state WHERE id=1');
      return { owner: null, offset: 0, expires: null, active_guest: row?.active_guest ?? null };
    },
    async createInvite() { return false; },
    async claimInvite() { return false; },
    async setActive(id) { await run('UPDATE state SET active_guest=? WHERE id=1', id); },
    // One statement both records the guest and reports blocked status:
    // a blocked guest writes nothing and returns false.
    async saveGuest(id, name, username, now) {
      const result = await run(
        'INSERT INTO guests(id,name,username,last_seen,last_message) ' +
        'SELECT ?,?,?,?,NULL WHERE NOT EXISTS (SELECT 1 FROM blocked WHERE guest=?) ' +
        'ON CONFLICT(id) DO UPDATE SET name=excluded.name, username=excluded.username, last_seen=excluded.last_seen',
        id, name, username, now, id,
      );
      return (result.meta?.changes || 0) > 0;
    },
    async block(id) {
      await db.batch([
        db.prepare('INSERT OR IGNORE INTO blocked VALUES(?)').bind(id),
        db.prepare('UPDATE state SET active_guest=NULL WHERE active_guest=?').bind(id),
      ]);
    },
    async unblock(id) {
      const result = await run('DELETE FROM blocked WHERE guest=?', id);
      return result.meta?.changes || 0;
    },
    async knownGuest(id, cutoff) {
      return !!(await first(
        'SELECT 1 AS found FROM guests WHERE id=? AND last_seen>? AND ' + notBlocked, id, cutoff));
    },
    async guestState(id, cutoff) {
      return first(
        'SELECT last_message FROM guests WHERE id=? AND last_seen>? AND ' + notBlocked, id, cutoff);
    },
    async listGuests(cutoff) {
      return all(
        'SELECT id,name,username FROM guests WHERE last_seen>? AND ' + notBlocked +
        ' ORDER BY last_seen DESC,id DESC LIMIT 8',
        cutoff,
      );
    },
    async findRoute(ref, cutoff) {
      return first(
        'SELECT guest, original, EXISTS(SELECT 1 FROM blocked WHERE guest=links.guest) AS blocked ' +
        'FROM links WHERE ref=? AND created>?',
        ref, cutoff,
      );
    },
    async findReverse(guest, original, cutoff) {
      return first('SELECT ref FROM links WHERE guest=? AND original=? AND created>?', guest, original, cutoff);
    },
    async latestRef(guest, cutoff) {
      return first(
        'SELECT ref FROM links WHERE guest=? AND created>? ORDER BY created DESC, ref DESC LIMIT 1',
        guest, cutoff,
      );
    },
    async cleanup(cutoff) {
      await db.batch([
        db.prepare('DELETE FROM links WHERE created<=?').bind(cutoff),
        db.prepare('DELETE FROM guests WHERE last_seen<=?').bind(cutoff),
        db.prepare('DELETE FROM processed_updates WHERE created<=?').bind(cutoff),
        db.prepare(
          'UPDATE state SET active_guest=NULL WHERE active_guest IS NOT NULL AND (' +
          'NOT EXISTS (SELECT 1 FROM guests WHERE guests.id=state.active_guest AND guests.last_seen>?) ' +
          'OR EXISTS (SELECT 1 FROM blocked WHERE guest=state.active_guest))',
        ).bind(cutoff),
      ]);
    },
    // Claim the update and read state in one batch round trip. A duplicate
    // or concurrently retried webhook inserts nothing and returns null.
    async beginUpdate(updateId, now) {
      const [state, claim] = await db.batch([
        db.prepare('SELECT active_guest FROM state WHERE id=1'),
        db.prepare('INSERT OR IGNORE INTO processed_updates(update_id,created) VALUES(?,?)')
          .bind(updateId, now),
      ]);
      if (!claim.meta?.changes) return null;
      return {
        owner: null, offset: 0, expires: null,
        active_guest: state.results?.[0]?.active_guest ?? null,
      };
    },
    async releaseUpdate(updateId) {
      await run('DELETE FROM processed_updates WHERE update_id=?', updateId);
    },
    async commitUpdate(updateId, result, now) {
      const statements = [];
      if (result?.mapping) {
        statements.push(
          db.prepare('INSERT OR REPLACE INTO links(ref,guest,original,created) VALUES(?,?,?,?)')
            .bind(...result.mapping, now),
        );
      }
      if (result && 'active' in result) {
        statements.push(db.prepare('UPDATE state SET active_guest=? WHERE id=1').bind(result.active));
      }
      if (result?.touch) {
        statements.push(
          db.prepare('UPDATE guests SET last_message=? WHERE id=?').bind(...result.touch));
      }
      if (statements.length) await db.batch(statements);
    },
  };
}

module.exports = { openD1Store };
