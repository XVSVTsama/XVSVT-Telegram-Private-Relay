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
    'CREATE TABLE IF NOT EXISTS allowlist (guest INTEGER PRIMARY KEY, created INTEGER NOT NULL);' +
    'DROP TABLE IF EXISTS usernames;' +
    'CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, guest INTEGER NOT NULL, direction TEXT NOT NULL, type TEXT NOT NULL, text TEXT, file_id TEXT, guest_message_id INTEGER, owner_message_id INTEGER, created INTEGER NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS messages_guest ON messages(guest, id);' +
    'CREATE INDEX IF NOT EXISTS messages_created ON messages(created);' +
    'CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, icon TEXT, color TEXT, sort INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS group_members (group_id INTEGER NOT NULL, guest INTEGER NOT NULL, PRIMARY KEY (group_id, guest));' +
    'CREATE INDEX IF NOT EXISTS group_members_guest ON group_members(guest);' +
    'CREATE TABLE IF NOT EXISTS read_markers (guest INTEGER PRIMARY KEY, last_read_id INTEGER NOT NULL DEFAULT 0);' +
    'CREATE TABLE IF NOT EXISTS guests (id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT, last_seen INTEGER NOT NULL, last_message INTEGER);' +
    'CREATE INDEX IF NOT EXISTS guests_last_seen ON guests(last_seen DESC, id DESC);' +
    'CREATE TABLE IF NOT EXISTS verification_challenges (guest INTEGER PRIMARY KEY, answer INTEGER NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, verified_at INTEGER, last_prompt_at INTEGER);' +
    'CREATE INDEX IF NOT EXISTS verification_challenges_expiry ON verification_challenges(expires);' +
    'CREATE TABLE IF NOT EXISTS turnstile_challenges (guest INTEGER PRIMARY KEY, challenge_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, verified_at INTEGER, last_prompt_at INTEGER, prompt_message_id INTEGER);' +
    'CREATE INDEX IF NOT EXISTS turnstile_challenges_expiry ON turnstile_challenges(expires);' +
    'CREATE INDEX IF NOT EXISTS turnstile_challenges_hash ON turnstile_challenges(challenge_hash);',
  );
  const guestColumns = db.prepare('PRAGMA table_info(guests)').all();
  if (!guestColumns.some(column => column.name === 'last_message')) {
    db.exec('ALTER TABLE guests ADD COLUMN last_message INTEGER');
  }
  if (!guestColumns.some(column => column.name === 'human_verified_at')) {
    db.exec('ALTER TABLE guests ADD COLUMN human_verified_at INTEGER');
  }
  const turnstileColumns = db.prepare('PRAGMA table_info(turnstile_challenges)').all();
  if (!turnstileColumns.some(column => column.name === 'prompt_message_id')) {
    db.exec('ALTER TABLE turnstile_challenges ADD COLUMN prompt_message_id INTEGER');
  }
  const stateColumns = db.prepare('PRAGMA table_info(state)').all();
  if (!stateColumns.some(column => column.name === 'active_guest')) {
    db.exec('ALTER TABLE state ADD COLUMN active_guest INTEGER');
  }
  if (!stateColumns.some(column => column.name === 'verify_ttl_days')) {
    db.exec('ALTER TABLE state ADD COLUMN verify_ttl_days INTEGER');
  }
  if (!stateColumns.some(column => column.name === 'notification_message_id')) {
    db.exec('ALTER TABLE state ADD COLUMN notification_message_id INTEGER');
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
    state: sql('SELECT owner, offset, expires, active_guest, verify_ttl_days FROM state WHERE id=1'),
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
    banned: sql('SELECT 1 AS found FROM blocked WHERE guest=?'),
    purgeChallenges: sql('DELETE FROM verification_challenges WHERE expires<=?'),
    purgeTurnstile: sql('DELETE FROM turnstile_challenges WHERE expires<=?'),
    getChallenge: sql('SELECT answer, expires, attempts, verified_at, last_prompt_at FROM verification_challenges WHERE guest=? AND expires>?'),
    saveChallenge: sql('INSERT INTO verification_challenges(guest,answer,expires,attempts,verified_at,last_prompt_at) VALUES(?,?,?,0,NULL,NULL) ON CONFLICT(guest) DO UPDATE SET answer=excluded.answer, expires=excluded.expires, attempts=0, verified_at=NULL, last_prompt_at=NULL'),
    createChallenge: sql('INSERT INTO verification_challenges(guest,answer,expires,attempts,verified_at,last_prompt_at) VALUES(?,?,?,0,NULL,NULL) ON CONFLICT(guest) DO UPDATE SET answer=excluded.answer, expires=excluded.expires, attempts=0, verified_at=NULL, last_prompt_at=NULL WHERE verification_challenges.expires<=? RETURNING guest'),
    claimPrompt: sql('UPDATE verification_challenges SET last_prompt_at=? WHERE guest=? AND expires>? AND verified_at IS NULL AND (last_prompt_at IS NULL OR last_prompt_at<=?) RETURNING guest'),
    recordAttempt: sql('UPDATE verification_challenges SET attempts=attempts+1 WHERE guest=? AND expires>? AND verified_at IS NULL AND attempts<5 RETURNING attempts'),
    completeChallenge: sql('UPDATE verification_challenges SET expires=?, verified_at=? WHERE guest=? AND expires>? AND verified_at IS NULL AND attempts<5'),
    consumeVerified: sql('DELETE FROM verification_challenges WHERE guest=? AND expires>? AND verified_at IS NOT NULL'),
    guestGate: sql('SELECT EXISTS(SELECT 1 FROM blocked WHERE guest=?) AS blocked, EXISTS(SELECT 1 FROM allowlist WHERE guest=?) AS allowed, EXISTS(SELECT 1 FROM guests WHERE id=? AND human_verified_at>?) AS verified'),
    allowed: sql('SELECT 1 AS found FROM allowlist WHERE guest=?'),
    allow: sql('INSERT OR IGNORE INTO allowlist VALUES(?,?)'),
    unallow: sql('DELETE FROM allowlist WHERE guest=?'),
    listAllowed: sql('SELECT allowlist.guest AS id, guests.name, guests.username FROM allowlist LEFT JOIN guests ON guests.id=allowlist.guest ORDER BY allowlist.created, allowlist.guest'),
    listBlocked: sql('SELECT blocked.guest AS id, guests.name, guests.username FROM blocked LEFT JOIN guests ON guests.id=blocked.guest ORDER BY blocked.guest'),
    setVerifyTtl: sql('UPDATE state SET verify_ttl_days=? WHERE id=1'),
    unverifyGuest: sql('UPDATE guests SET human_verified_at=NULL WHERE id=? AND human_verified_at IS NOT NULL'),
    unverifyChallenge: sql('DELETE FROM turnstile_challenges WHERE guest=?'),
    rememberUsername: sql('INSERT INTO guests(id,name,username,last_seen,last_message) VALUES(?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username WHERE guests.username IS NOT excluded.username OR guests.name IS NOT excluded.name'),
    findByUsername: sql('SELECT id FROM guests WHERE lower(username)=?'),
    guestInfo: sql('SELECT guests.name, guests.username, guests.last_seen, guests.human_verified_at, EXISTS(SELECT 1 FROM blocked WHERE guest=?) AS blocked, EXISTS(SELECT 1 FROM allowlist WHERE guest=?) AS allowed FROM (SELECT ? AS id) LEFT JOIN guests ON guests.id=?'),
    getTurnstile: sql('SELECT challenge_hash,expires,verified_at,last_prompt_at,prompt_message_id FROM turnstile_challenges WHERE guest=? AND expires>?'),
    getTurnstileByHash: sql('SELECT guest,challenge_hash,expires,verified_at,last_prompt_at,prompt_message_id FROM turnstile_challenges WHERE challenge_hash=? AND expires>?'),
    createTurnstile: sql('INSERT INTO turnstile_challenges(guest,challenge_hash,expires,verified_at,last_prompt_at) VALUES(?,?,?,NULL,?) ON CONFLICT(guest) DO UPDATE SET challenge_hash=excluded.challenge_hash,expires=excluded.expires,verified_at=NULL,last_prompt_at=excluded.last_prompt_at,prompt_message_id=NULL WHERE turnstile_challenges.expires<=? OR (turnstile_challenges.verified_at IS NULL AND (turnstile_challenges.last_prompt_at IS NULL OR turnstile_challenges.last_prompt_at<=?)) RETURNING guest'),
    completeTurnstile: sql('UPDATE turnstile_challenges SET verified_at=? WHERE challenge_hash=? AND expires>? AND verified_at IS NULL'),
    setTurnstilePrompt: sql('UPDATE turnstile_challenges SET prompt_message_id=? WHERE guest=? AND challenge_hash=?'),
    consumeTurnstileGuest: sql('INSERT INTO guests(id,name,username,last_seen,last_message,human_verified_at) SELECT ?,?,?,?,NULL,? WHERE EXISTS(SELECT 1 FROM turnstile_challenges WHERE guest=? AND expires>? AND verified_at IS NOT NULL) ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username,last_seen=excluded.last_seen,human_verified_at=COALESCE(guests.human_verified_at,excluded.human_verified_at)'),
    consumeTurnstileDelete: sql('DELETE FROM turnstile_challenges WHERE guest=? AND expires>? AND verified_at IS NOT NULL'),
  };

  const first = async (query, ...params) => db.prepare(query).get(...params) || null;
  const all = async (query, ...params) => db.prepare(query).all(...params);
  const run = async (query, ...params) => {
    const result = db.prepare(query).run(...params);
    return { meta: { changes: Number(result.changes) } };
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
    async isBlocked(id) { return !!statements.banned.get(id); },
    async getChallenge(guestId, now) {
      const row = statements.getChallenge.get(guestId, now);
      return row ? {
        answer: row.answer, expires: row.expires, attempts: row.attempts,
        verifiedAt: row.verified_at, lastPromptAt: row.last_prompt_at,
      } : null;
    },
    async saveChallenge(guestId, answer, expires) {
      statements.saveChallenge.run(guestId, answer, expires);
    },
    async createChallengeIfAbsent(guestId, answer, expires, now) {
      return !!statements.createChallenge.get(guestId, answer, expires, now);
    },
    async claimChallengePrompt(guestId, now, cooldownMs) {
      return !!statements.claimPrompt.get(now, guestId, now, now - cooldownMs);
    },
    async recordChallengeAttempt(guestId, now) {
      return statements.recordAttempt.get(guestId, now)?.attempts ?? null;
    },
    async completeChallenge(guestId, now, verifiedExpires) {
      return statements.completeChallenge.run(verifiedExpires, now, guestId, now).changes > 0;
    },
    async consumeVerified(guestId, now) {
      return statements.consumeVerified.run(guestId, now).changes > 0;
    },
    async guestGate(id, verifiedAfter = 0) {
      const row = statements.guestGate.get(id, id, id, verifiedAfter);
      return { blocked: !!row?.blocked, allowed: !!row?.allowed, verified: !!row?.verified };
    },
    async isAllowed(id) { return !!statements.allowed.get(id); },
    async allow(id, now) { return statements.allow.run(id, now).changes > 0; },
    async unallow(id) { return statements.unallow.run(id).changes; },
    async listAllowed() { return statements.listAllowed.all(); },
    async listBlocked() { return statements.listBlocked.all(); },
    async setVerifyTtlDays(days) { statements.setVerifyTtl.run(days); },
    async unverify(id) {
      const changed = statements.unverifyGuest.run(id).changes;
      statements.unverifyChallenge.run(id);
      return changed > 0;
    },
    async rememberUsername(id, name, username, now) {
      statements.rememberUsername.run(id, name, username, now);
    },
    async findGuestByUsername(username) {
      return statements.findByUsername.get(username)?.id ?? null;
    },
    async guestInfo(id) { return statements.guestInfo.get(id, id, id, id) || null; },
    async getTurnstileChallenge(guestId, now) {
      const row = statements.getTurnstile.get(guestId, now);
      return row ? {
        challengeHash: row.challenge_hash, expires: row.expires,
        verifiedAt: row.verified_at, lastPromptAt: row.last_prompt_at,
        promptMessageId: row.prompt_message_id,
      } : null;
    },
    async getTurnstileChallengeByHash(challengeHash, now) {
      const row = statements.getTurnstileByHash.get(challengeHash, now);
      return row ? {
        guest: row.guest, challengeHash: row.challenge_hash, expires: row.expires,
        verifiedAt: row.verified_at, lastPromptAt: row.last_prompt_at,
        promptMessageId: row.prompt_message_id,
      } : null;
    },
    async createTurnstileChallenge(guestId, challengeHash, expires, now, cooldownMs) {
      return !!statements.createTurnstile.get(
        guestId, challengeHash, expires, now, now, now - cooldownMs);
    },
    async setTurnstilePromptMessage(guestId, challengeHash, messageId) {
      statements.setTurnstilePrompt.run(messageId, guestId, challengeHash);
    },
    async completeTurnstileChallenge(challengeHash, now) {
      return statements.completeTurnstile.run(now, challengeHash, now).changes > 0;
    },
    async consumeTurnstilePass(guestId, name, username, now) {
      const changed = statements.consumeTurnstileGuest
        .run(guestId, name, username, now, now, guestId, now).changes;
      statements.consumeTurnstileDelete.run(guestId, now);
      return changed > 0;
    },
    async knownGuest(id, cutoff) { return !!statements.knownGuest.get(id, cutoff); },
    async guestState(id, cutoff) { return statements.guestState.get(id, cutoff) || null; },
    async listGuests(cutoff) { return statements.guests.all(cutoff); },
    async findRoute(ref, cutoff) {
      return statements.route.get(ref, cutoff) || statements.legacy.get(ref, cutoff) || null;
    },
    async findReverse(guest, original, cutoff) { return statements.reverse.get(guest, original, cutoff) || null; },
    async latestRef(guest, cutoff) { return statements.latest.get(guest, cutoff, guest, cutoff) || null; },
    async recordMessage(message) {
      const row = await first(
        'INSERT INTO messages(guest,direction,type,text,file_id,guest_message_id,' +
        'owner_message_id,created) VALUES(?,?,?,?,?,?,?,?) RETURNING id',
        message.guest, message.direction, message.type, message.text || null,
        message.fileId || null, message.guestMessageId || null,
        message.ownerMessageId || null, message.created);
      return row?.id ?? null;
    },
    async webGuests() {
      return all(
        'SELECT guests.id, guests.name, guests.username, guests.last_seen, ' +
        'guests.human_verified_at, ' +
        'EXISTS(SELECT 1 FROM blocked WHERE guest=guests.id) AS blocked, ' +
        'EXISTS(SELECT 1 FROM allowlist WHERE guest=guests.id) AS allowed, ' +
        '(SELECT COUNT(*) FROM messages WHERE guest=guests.id AND direction=\'in\' ' +
        'AND id>COALESCE((SELECT last_read_id FROM read_markers WHERE guest=guests.id),0)) AS unread, ' +
        '(SELECT text FROM messages WHERE guest=guests.id ORDER BY id DESC LIMIT 1) AS last_text, ' +
        '(SELECT type FROM messages WHERE guest=guests.id ORDER BY id DESC LIMIT 1) AS last_type, ' +
        '(SELECT created FROM messages WHERE guest=guests.id ORDER BY id DESC LIMIT 1) AS last_created, ' +
        '(SELECT MAX(id) FROM messages WHERE guest=guests.id) AS last_message_id ' +
        'FROM guests ORDER BY COALESCE(last_created, guests.last_seen) DESC');
    },
    async listGroups() {
      return all('SELECT id,name,icon,color,sort FROM groups ORDER BY sort,id');
    },
    async listGroupMembers() {
      return all('SELECT group_id,guest FROM group_members');
    },
    async listMessages(guest, beforeId, limit) {
      const rows = beforeId
        ? await all('SELECT * FROM messages WHERE guest=? AND id<? ORDER BY id DESC LIMIT ?',
            guest, beforeId, limit)
        : await all('SELECT * FROM messages WHERE guest=? ORDER BY id DESC LIMIT ?',
            guest, limit);
      return rows.reverse();
    },
    async messagesSince(guest, afterId) {
      return all('SELECT * FROM messages WHERE guest=? AND id>? ORDER BY id LIMIT 200',
        guest, afterId);
    },
    async getMessagesByIds(ids) {
      if (!ids.length) return [];
      return all('SELECT * FROM messages WHERE id IN (' +
        ids.map(() => '?').join(',') + ') ORDER BY created,id', ...ids);
    },
    async getMessagesForGuests(guestIds) {
      if (!guestIds.length) return [];
      return all('SELECT * FROM messages WHERE guest IN (' +
        guestIds.map(() => '?').join(',') + ') ORDER BY created,id LIMIT 1000', ...guestIds);
    },
    async deleteMessageRecords(ids) {
      if (!ids.length) return 0;
      const result = await run('DELETE FROM messages WHERE id IN (' +
        ids.map(() => '?').join(',') + ')', ...ids);
      return result.meta?.changes || 0;
    },
    async markRead(guest, upToId) {
      await run(
        'INSERT INTO read_markers(guest,last_read_id) VALUES(?,?) ' +
        'ON CONFLICT(guest) DO UPDATE SET last_read_id=MAX(last_read_id,excluded.last_read_id)',
        guest, upToId);
    },
    async createGroup(name, icon, color, now) {
      const row = await first(
        'INSERT INTO groups(name,icon,color,sort,created) VALUES(?,?,?,' +
        '(SELECT COALESCE(MAX(sort),0)+1 FROM groups),?) RETURNING id',
        name, icon || null, color || null, now);
      return row?.id ?? null;
    },
    async updateGroup(id, name, icon, color) {
      const result = await run(
        'UPDATE groups SET name=?,icon=?,color=? WHERE id=?',
        name, icon || null, color || null, id);
      return (result.meta?.changes || 0) > 0;
    },
    async deleteGroup(id) {
      await run('DELETE FROM group_members WHERE group_id=?', id);
      const result = await run('DELETE FROM groups WHERE id=?', id);
      return (result.meta?.changes || 0) > 0;
    },
    async reorderGroups(ids) {
      for (const [index, id] of ids.entries()) {
        await run('UPDATE groups SET sort=? WHERE id=?', index + 1, id);
      }
    },
    async setGroupMember(groupId, guest, member) {
      if (member) {
        await run('INSERT OR IGNORE INTO group_members VALUES(?,?)', groupId, guest);
      } else {
        await run('DELETE FROM group_members WHERE group_id=? AND guest=?', groupId, guest);
      }
    },
    async touchGuestMessage(id, messageId) {
      await run('UPDATE guests SET last_message=? WHERE id=?', messageId, id);
    },
    async unreadSummary() {
      return all(
        'SELECT guests.id, guests.name, guests.username, COUNT(messages.id) AS unread ' +
        'FROM guests JOIN messages ON messages.guest=guests.id AND messages.direction=\'in\' ' +
        'AND messages.id>COALESCE((SELECT last_read_id FROM read_markers ' +
        'WHERE guest=guests.id),0) GROUP BY guests.id ORDER BY MAX(messages.id) DESC');
    },
    async getNotificationId() {
      const row = await first('SELECT notification_message_id FROM state WHERE id=1');
      return row?.notification_message_id ?? null;
    },
    async setNotificationId(id) {
      await run('UPDATE state SET notification_message_id=? WHERE id=1', id);
    },
    async resetTargets() {
      const chats = new Map();
      const bump = (id, maxId) => {
        if (Number.isSafeInteger(id) && Number.isSafeInteger(maxId)) {
          chats.set(id, Math.max(chats.get(id) || 0, maxId));
        }
      };
      for (const row of db.prepare('SELECT id, last_message FROM guests').all()) {
        bump(row.id, row.last_message || 1);
      }
      for (const row of db.prepare(
        'SELECT guest, MAX(original) AS max_id FROM links GROUP BY guest').all()) {
        bump(row.guest, row.max_id);
      }
      for (const row of db.prepare(
        'SELECT guest, MAX(original) AS max_id FROM routes GROUP BY guest').all()) {
        bump(row.guest, row.max_id);
      }
      for (const row of db.prepare(
        'SELECT guest, prompt_message_id FROM turnstile_challenges ' +
        'WHERE prompt_message_id IS NOT NULL').all()) {
        bump(row.guest, row.prompt_message_id);
      }
      for (const row of db.prepare(
        'SELECT guest FROM blocked UNION SELECT guest FROM allowlist').all()) {
        if (!chats.has(row.guest)) chats.set(row.guest, 1);
      }
      return [...chats].map(([chatId, maxId]) => ({ chatId, maxId }));
    },
    async resetAll() {
      const tables = ['guests', 'links', 'routes', 'blocked', 'allowlist', 'messages',
        'groups', 'group_members', 'read_markers', 'verification_challenges',
        'turnstile_challenges'];
      const counts = {};
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const table of tables) {
          counts[table] = db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
          db.exec('DELETE FROM ' + table);
        }
        db.exec('UPDATE state SET active_guest=NULL, verify_ttl_days=NULL, ' +
          'invite=NULL, expires=NULL, notification_message_id=NULL WHERE id=1');
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return counts;
    },
    async cleanup(cutoff, now = Date.now()) {
      statements.purgeRoutes.run(cutoff);
      statements.purgeLinks.run(cutoff);
      statements.purgeGuests.run(cutoff);
      statements.purgeChallenges.run(now);
      statements.purgeTurnstile.run(now);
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
