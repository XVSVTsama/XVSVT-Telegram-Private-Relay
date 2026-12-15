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
      const row = await first('SELECT active_guest, verify_ttl_days FROM state WHERE id=1');
      return { owner: null, offset: 0, expires: null, active_guest: row?.active_guest ?? null,
        verify_ttl_days: row?.verify_ttl_days ?? null };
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
    async getChallenge(guestId, now) {
      const row = await first(
        'SELECT answer, expires, attempts, verified_at, last_prompt_at ' +
        'FROM verification_challenges WHERE guest=? AND expires>?', guestId, now);
      return row ? {
        answer: row.answer, expires: row.expires, attempts: row.attempts,
        verifiedAt: row.verified_at, lastPromptAt: row.last_prompt_at,
      } : null;
    },
    async saveChallenge(guestId, answer, expires) {
      await run(
        'INSERT INTO verification_challenges(guest,answer,expires,attempts,verified_at,last_prompt_at) ' +
        'VALUES(?,?,?,0,NULL,NULL) ON CONFLICT(guest) DO UPDATE SET answer=excluded.answer, ' +
        'expires=excluded.expires, attempts=0, verified_at=NULL, last_prompt_at=NULL',
        guestId, answer, expires);
    },
    async createChallengeIfAbsent(guestId, answer, expires, now) {
      return !!await first(
        'INSERT INTO verification_challenges(guest,answer,expires,attempts,verified_at,last_prompt_at) ' +
        'VALUES(?,?,?,0,NULL,NULL) ON CONFLICT(guest) DO UPDATE SET answer=excluded.answer, ' +
        'expires=excluded.expires, attempts=0, verified_at=NULL, last_prompt_at=NULL ' +
        'WHERE verification_challenges.expires<=? RETURNING guest',
        guestId, answer, expires, now);
    },
    async claimChallengePrompt(guestId, now, cooldownMs) {
      return !!await first(
        'UPDATE verification_challenges SET last_prompt_at=? WHERE guest=? AND expires>? ' +
        'AND verified_at IS NULL AND (last_prompt_at IS NULL OR last_prompt_at<=?) RETURNING guest',
        now, guestId, now, now - cooldownMs);
    },
    async recordChallengeAttempt(guestId, now) {
      const row = await first(
        'UPDATE verification_challenges SET attempts=attempts+1 WHERE guest=? AND expires>? ' +
        'AND verified_at IS NULL AND attempts<5 RETURNING attempts', guestId, now);
      return row?.attempts ?? null;
    },
    async completeChallenge(guestId, now, verifiedExpires) {
      const result = await run(
        'UPDATE verification_challenges SET expires=?, verified_at=? WHERE guest=? AND expires>? ' +
        'AND verified_at IS NULL AND attempts<5', verifiedExpires, now, guestId, now);
      return (result.meta?.changes || 0) > 0;
    },
    async consumeVerified(guestId, now) {
      const result = await run(
        'DELETE FROM verification_challenges WHERE guest=? AND expires>? AND verified_at IS NOT NULL',
        guestId, now);
      return (result.meta?.changes || 0) > 0;
    },
    async guestGate(id, verifiedAfter = 0) {
      const row = await first(
        'SELECT EXISTS(SELECT 1 FROM blocked WHERE guest=?) AS blocked, ' +
        'EXISTS(SELECT 1 FROM allowlist WHERE guest=?) AS allowed, ' +
        'EXISTS(SELECT 1 FROM guests WHERE id=? AND human_verified_at>?) AS verified',
        id, id, id, verifiedAfter);
      return { blocked: !!row?.blocked, allowed: !!row?.allowed, verified: !!row?.verified };
    },
    async isAllowed(id) {
      return !!await first('SELECT 1 AS found FROM allowlist WHERE guest=?', id);
    },
    async allow(id, now) {
      const result = await run('INSERT OR IGNORE INTO allowlist VALUES(?,?)', id, now);
      return (result.meta?.changes || 0) > 0;
    },
    async unallow(id) {
      const result = await run('DELETE FROM allowlist WHERE guest=?', id);
      return result.meta?.changes || 0;
    },
    async listAllowed() {
      return all(
        'SELECT allowlist.guest AS id, guests.name, guests.username FROM allowlist ' +
        'LEFT JOIN guests ON guests.id=allowlist.guest ORDER BY allowlist.created, allowlist.guest');
    },
    async listBlocked() {
      return all(
        'SELECT blocked.guest AS id, guests.name, guests.username FROM blocked ' +
        'LEFT JOIN guests ON guests.id=blocked.guest ORDER BY blocked.guest');
    },
    async setVerifyTtlDays(days) {
      await run('UPDATE state SET verify_ttl_days=? WHERE id=1', days);
    },
    async unverify(id) {
      const results = await db.batch([
        db.prepare('UPDATE guests SET human_verified_at=NULL WHERE id=? AND human_verified_at IS NOT NULL').bind(id),
        db.prepare('DELETE FROM turnstile_challenges WHERE guest=?').bind(id),
      ]);
      return (results[0]?.meta?.changes ?? 0) > 0;
    },
    async rememberUsername(id, name, username, now) {
      await run(
        'INSERT INTO guests(id,name,username,last_seen,last_message) VALUES(?,?,?,?,NULL) ' +
        'ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username ' +
        'WHERE guests.username IS NOT excluded.username OR guests.name IS NOT excluded.name',
        id, name, username, now);
    },
    async findGuestByUsername(username) {
      const row = await first(
        'SELECT id FROM guests WHERE lower(username)=?', username);
      return row?.id ?? null;
    },
    async guestInfo(id) {
      return first(
        'SELECT guests.name, guests.username, guests.last_seen, guests.human_verified_at, ' +
        'EXISTS(SELECT 1 FROM blocked WHERE guest=?) AS blocked, ' +
        'EXISTS(SELECT 1 FROM allowlist WHERE guest=?) AS allowed ' +
        'FROM (SELECT ? AS id) LEFT JOIN guests ON guests.id=?', id, id, id, id);
    },
    async getTurnstileChallenge(guestId, now) {
      const row = await first(
        'SELECT challenge_hash,expires,verified_at,last_prompt_at,prompt_message_id ' +
        'FROM turnstile_challenges WHERE guest=? AND expires>?', guestId, now);
      return row ? {
        challengeHash: row.challenge_hash, expires: row.expires,
        verifiedAt: row.verified_at, lastPromptAt: row.last_prompt_at,
        promptMessageId: row.prompt_message_id,
      } : null;
    },
    async getTurnstileChallengeByHash(challengeHash, now) {
      const row = await first(
        'SELECT guest,challenge_hash,expires,verified_at,last_prompt_at,prompt_message_id ' +
        'FROM turnstile_challenges WHERE challenge_hash=? AND expires>?', challengeHash, now);
      return row ? {
        guest: row.guest, challengeHash: row.challenge_hash, expires: row.expires,
        verifiedAt: row.verified_at, lastPromptAt: row.last_prompt_at,
        promptMessageId: row.prompt_message_id,
      } : null;
    },
    async createTurnstileChallenge(guestId, challengeHash, expires, now, cooldownMs) {
      return !!await first(
        'INSERT INTO turnstile_challenges(guest,challenge_hash,expires,verified_at,last_prompt_at) ' +
        'VALUES(?,?,?,NULL,?) ON CONFLICT(guest) DO UPDATE SET challenge_hash=excluded.challenge_hash,' +
        'expires=excluded.expires,verified_at=NULL,last_prompt_at=excluded.last_prompt_at,' +
        'prompt_message_id=NULL ' +
        'WHERE turnstile_challenges.expires<=? OR (turnstile_challenges.verified_at IS NULL AND ' +
        '(turnstile_challenges.last_prompt_at IS NULL OR turnstile_challenges.last_prompt_at<=?)) ' +
        'RETURNING guest',
        guestId, challengeHash, expires, now, now, now - cooldownMs);
    },
    async setTurnstilePromptMessage(guestId, challengeHash, messageId) {
      await run(
        'UPDATE turnstile_challenges SET prompt_message_id=? WHERE guest=? AND challenge_hash=?',
        messageId, guestId, challengeHash);
    },
    async completeTurnstileChallenge(challengeHash, now) {
      const result = await run(
        'UPDATE turnstile_challenges SET verified_at=? WHERE challenge_hash=? AND expires>? ' +
        'AND verified_at IS NULL', now, challengeHash, now);
      return (result.meta?.changes || 0) > 0;
    },
    async consumeTurnstilePass(guestId, name, username, now) {
      const results = await db.batch([
        db.prepare(
          'INSERT INTO guests(id,name,username,last_seen,last_message,human_verified_at) ' +
          'SELECT ?,?,?,?,NULL,? WHERE EXISTS(SELECT 1 FROM turnstile_challenges ' +
          'WHERE guest=? AND expires>? AND verified_at IS NOT NULL) ' +
          'ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username,' +
          'last_seen=excluded.last_seen,' +
          'human_verified_at=COALESCE(guests.human_verified_at,excluded.human_verified_at)',
        ).bind(guestId, name, username, now, now, guestId, now),
        db.prepare(
          'DELETE FROM turnstile_challenges WHERE guest=? AND expires>? AND verified_at IS NOT NULL',
        ).bind(guestId, now),
      ]);
      return (results[0]?.meta?.changes ?? results[0]?.changes ?? 0) > 0;
    },
    async isBlocked(id) {
      return !!await first('SELECT 1 AS found FROM blocked WHERE guest=?', id);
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
      const results = await db.batch([
        db.prepare('DELETE FROM group_members WHERE group_id=?').bind(id),
        db.prepare('DELETE FROM groups WHERE id=?').bind(id),
      ]);
      return (results[1]?.meta?.changes ?? 0) > 0;
    },
    async reorderGroups(ids) {
      await db.batch(ids.map((id, index) =>
        db.prepare('UPDATE groups SET sort=? WHERE id=?').bind(index + 1, id)));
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
      for (const row of await all(
        'SELECT id, last_message FROM guests')) bump(row.id, row.last_message || 1);
      for (const row of await all(
        'SELECT guest, MAX(original) AS max_id FROM links GROUP BY guest')) {
        bump(row.guest, row.max_id);
      }
      for (const row of await all(
        'SELECT guest, prompt_message_id FROM turnstile_challenges ' +
        'WHERE prompt_message_id IS NOT NULL')) bump(row.guest, row.prompt_message_id);
      for (const row of await all(
        'SELECT guest FROM blocked UNION SELECT guest FROM allowlist')) {
        if (!chats.has(row.guest)) chats.set(row.guest, 1);
      }
      return [...chats].map(([chatId, maxId]) => ({ chatId, maxId }));
    },
    async resetAll() {
      const tables = ['guests', 'links', 'blocked', 'allowlist', 'messages', 'groups',
        'group_members', 'read_markers', 'verification_challenges',
        'turnstile_challenges', 'processed_updates'];
      const counts = {};
      for (const table of tables) {
        const row = await first('SELECT COUNT(*) AS n FROM ' + table);
        counts[table] = row?.n || 0;
      }
      await db.batch([
        ...tables.map(table => db.prepare('DELETE FROM ' + table)),
        db.prepare('UPDATE state SET active_guest=NULL, verify_ttl_days=NULL, ' +
          'notification_message_id=NULL WHERE id=1'),
      ]);
      return counts;
    },
    async cleanup(cutoff, now = Date.now()) {
      await db.batch([
        db.prepare('DELETE FROM links WHERE created<=?').bind(cutoff),
        db.prepare('DELETE FROM guests WHERE last_seen<=?').bind(cutoff),
        db.prepare('DELETE FROM processed_updates WHERE created<=?').bind(cutoff),
        db.prepare('DELETE FROM turnstile_challenges WHERE expires<=?').bind(now),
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
        db.prepare('SELECT active_guest, verify_ttl_days FROM state WHERE id=1'),
        db.prepare('INSERT OR IGNORE INTO processed_updates(update_id,created) VALUES(?,?)')
          .bind(updateId, now),
      ]);
      if (!claim.meta?.changes) return null;
      return {
        owner: null, offset: 0, expires: null,
        active_guest: state.results?.[0]?.active_guest ?? null,
        verify_ttl_days: state.results?.[0]?.verify_ttl_days ?? null,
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
