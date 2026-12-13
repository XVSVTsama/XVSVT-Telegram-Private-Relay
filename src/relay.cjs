'use strict';
const { DatabaseSync } = require('node:sqlite');
const { randomBytes, createHash } = require('node:crypto');

const HOUR = 3600000;
const TTL = 30 * 24 * HOUR;
const digest = value => createHash('sha256').update(value).digest('hex');
const content = ['text', 'photo', 'video', 'animation', 'audio', 'document', 'voice',
  'video_note', 'sticker', 'location', 'venue', 'contact', 'dice', 'poll'];
const adminHelp = '你是管理员。可引用来信回复，也可用回复键盘切换访客后直接发送。引用来信发送 /block 屏蔽，/unblock 解除。回复关联保留 30 天。';
const guestHelp = '直接发消息即可联系管理员，回复会送到这里。管理员能看到你的昵称和 Telegram ID。支持文字、照片、语音和文件。';

function guestName(from) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ')
    .replace(/[\p{C}\s]+/gu, ' ').trim();
  return Array.from(name || '访客').slice(0, 24).join('');
}
function guestUsername(from) {
  return typeof from.username === 'string' ? from.username.slice(0, 64) : null;
}

function openRelay(file, call, now = Date.now, botUsername = 'telegrambot') {
  botUsername = String(botUsername).replace(/^@/, '').trim().toLowerCase();
  if (!/^[a-z0-9_]{5,32}$/.test(botUsername)) throw new Error('USERNAME');
  const db = new DatabaseSync(file);
  db.exec(    'PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;' +
    'CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, owner INTEGER, invite TEXT, expires INTEGER, offset INTEGER DEFAULT 0);' +
    'INSERT OR IGNORE INTO state(id) VALUES(1);' +
    'CREATE TABLE IF NOT EXISTS routes (ref INTEGER PRIMARY KEY, guest INTEGER, original INTEGER, created INTEGER);' +
    'CREATE INDEX IF NOT EXISTS routes_date ON routes(created);' +
    'CREATE TABLE IF NOT EXISTS links (ref INTEGER NOT NULL UNIQUE, guest INTEGER NOT NULL, original INTEGER NOT NULL, created INTEGER NOT NULL, UNIQUE(guest,original));' +
    'CREATE INDEX IF NOT EXISTS links_date ON links(created);' +
    'CREATE INDEX IF NOT EXISTS links_guest ON links(guest);' +
    'CREATE TABLE IF NOT EXISTS blocked (guest INTEGER PRIMARY KEY);' +
    'CREATE TABLE IF NOT EXISTS guests (id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT, last_seen INTEGER NOT NULL, last_message INTEGER);');
  const guestColumns = db.prepare('PRAGMA table_info(guests)').all();
  if (!guestColumns.some(column => column.name === 'last_message')) db.exec('ALTER TABLE guests ADD COLUMN last_message INTEGER');
  const stateColumns = db.prepare('PRAGMA table_info(state)').all();
  if (!stateColumns.some(column => column.name === 'active_guest')) db.exec('ALTER TABLE state ADD COLUMN active_guest INTEGER');
  db.exec("INSERT OR IGNORE INTO guests(id,name,last_seen) SELECT guest,'访客 ' || guest,MAX(created) FROM (SELECT guest,created FROM routes UNION ALL SELECT guest,created FROM links) GROUP BY guest");
  const sql = query => db.prepare(query);
  const state = sql('SELECT owner, offset, expires, active_guest FROM state WHERE id=1');
  const activeGuest = sql('SELECT active_guest FROM state WHERE id=1');
  const setActive = sql('UPDATE state SET active_guest=? WHERE id=1');
  const advance = sql('UPDATE state SET offset=? WHERE id=1');
  const createInvite = sql('UPDATE state SET invite=?, expires=? WHERE id=1 AND owner IS NULL');
  const claim = sql('UPDATE state SET owner=?, invite=NULL, expires=NULL WHERE id=1 AND owner IS NULL AND invite=? AND expires>?');
  // Old routes contain no reliable reverse pairing for administrator replies.
  const legacy = sql('SELECT guest, original FROM routes WHERE ref=? AND created>?');
  const route = sql('SELECT guest, original FROM links WHERE ref=? AND created>?');
  const reverse = sql('SELECT ref FROM links WHERE guest=? AND original=? AND created>?');
  const latest = sql('SELECT ref FROM (SELECT ref,created FROM links WHERE guest=? AND created>? UNION ALL SELECT ref,created FROM routes WHERE guest=? AND created>?) ORDER BY created DESC, ref DESC LIMIT 1');
  const knownGuest = sql('SELECT 1 FROM guests WHERE id=? AND last_seen>?');
  const guests = sql('SELECT id,name,username FROM guests WHERE last_seen>? AND id NOT IN (SELECT guest FROM blocked) ORDER BY last_seen DESC,id DESC LIMIT 8');
  const guestState = sql('SELECT last_message FROM guests WHERE id=? AND last_seen>?');
  const saveGuest = sql('INSERT INTO guests(id,name,username,last_seen,last_message) VALUES(?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET name=excluded.name, username=excluded.username, last_seen=excluded.last_seen');
  const touchGuestMessage = sql('UPDATE guests SET last_message=? WHERE id=?');
  const save = sql('INSERT OR REPLACE INTO links (ref,guest,original,created) VALUES (?,?,?,?)');
  const purge = sql('DELETE FROM routes WHERE created<=?');
  const purgeLinks = sql('DELETE FROM links WHERE created<=?');
  const purgeGuests = sql('DELETE FROM guests WHERE last_seen<=?');
  const clearStaleActive = sql('UPDATE state SET active_guest=NULL WHERE active_guest IS NOT NULL AND NOT EXISTS (SELECT 1 FROM guests WHERE guests.id=state.active_guest AND guests.last_seen>?)');
  const clearBlockedActive = sql('UPDATE state SET active_guest=NULL WHERE active_guest IN (SELECT guest FROM blocked)');
  const banned = sql('SELECT 1 FROM blocked WHERE guest=?');
  const block = sql('INSERT OR IGNORE INTO blocked VALUES(?)');
  const unblock = sql('DELETE FROM blocked WHERE guest=?');
  let nextPurge = 0;

  function invite() {
    const code = randomBytes(24).toString('base64url');
    if (!createInvite.run(digest(code), now() + HOUR).changes) throw new Error('ALREADY_BOUND');
    return code;
  }
  function status() {
    const { owner, offset, expires, active_guest } = state.get();
    return { bound: !!owner, offset, inviteExpires: expires || null, activeGuest: active_guest || null };
  }
  function keyboardFor(selected = activeGuest.get()?.active_guest || null) {
    const keyboard = guests.all(now() - TTL).map(row => {
      const suffix = (row.username ? ' @' + row.username : '') + '（' + row.id + '）';
      const prefix = '沟通：';
      return [{ text: prefix + Array.from(row.name).slice(0, Math.max(1, 64 - Array.from(prefix + suffix).length)).join('') + suffix }];
    });
    keyboard.push(selected ? [{ text: '刷新用户列表' }, { text: '取消当前用户' }] : [{ text: '刷新用户列表' }]);
    return { keyboard, resize_keyboard: true, is_persistent: true,
      input_field_placeholder: selected ? '发送给当前访客，或切换其他访客' : '点选访客，或回复来信' };
  }
  function buttonGuest(text) {
    return text.match(/^(?:沟通|切换)：.*?（(\d{1,16})）$/)?.[1];
  }
  function cleanup() {
    if (now() >= nextPurge) {
      const cutoff = now() - TTL;
      purge.run(cutoff);
      purgeLinks.run(cutoff);
      purgeGuests.run(cutoff);
      clearStaleActive.run(cutoff);
      clearBlockedActive.run();
      nextPurge = now() + HOUR;
    }
  }
  const find = ref => ref && (route.get(ref, now() - TTL) || legacy.get(ref, now() - TTL));
  async function tell(id, text, reply_markup) {
    try { await call('sendMessage', { chat_id: id, text, ...(reply_markup ? { reply_markup } : {}) }); }
    catch (error) { if (error.code === 401) throw error; }
  }
  async function deliver(m, owner) {
    if (m.chat?.type !== 'private' || !Number.isSafeInteger(m.from?.id) || m.from.id <= 0 ||
        m.from.id !== m.chat.id || m.from.is_bot || !Number.isSafeInteger(m.message_id)) return;
    const id = m.chat.id;
    const text = m.text?.trim() || '';
    if (!owner) {
      const start = text.match(/^\/start(?:@([a-zA-Z0-9_]+))?\s+([a-zA-Z0-9_-]{32})$/i);
      const usernameMatches = start && (!start[1] || start[1].toLowerCase() === botUsername);
      if (usernameMatches && claim.run(id, digest(start[2]), now()).changes) {
        await tell(id, '管理员绑定成功。' + adminHelp);
      } else {
        await tell(id, '暂未开放收件，消息未转交。请稍后再试。');
      }
      return;
    }
    const admin = id === owner;
    if (!admin) saveGuest.run(id, guestName(m.from), guestUsername(m.from), now());
    if (!admin && banned.get(id)) return;
    const command = text.match(/^\/(start|help)(?:@([a-zA-Z0-9_]+))?(?:\s|$)/i);
    if (command && (!command[2] || command[2].toLowerCase() === botUsername)) {
      await tell(id, admin ? adminHelp : guestHelp, admin ? keyboardFor() : undefined);
      return;
    }
    if (admin) {
      const chosen = buttonGuest(text);
      if (chosen && Number.isSafeInteger(Number(chosen)) && knownGuest.get(Number(chosen), now() - TTL) && !banned.get(Number(chosen))) {
        setActive.run(Number(chosen));
        await tell(id, '已切换到访客 ' + chosen + '。之后直接发送的文字会发给该访客。', keyboardFor(Number(chosen)));
        return;
      }
      if (/^(?:沟通|切换)：/.test(text)) {
        await tell(id, '该访客按钮已失效或不可用，请刷新用户列表后重新选择。', keyboardFor());
        return;
      }
      if (text === '取消当前用户') {
        setActive.run(null);
        await tell(id, '已取消当前访客。请引用来信，或从回复键盘选择访客。', keyboardFor(null));
        return;
      }
      if (text === '刷新用户列表') {
        await tell(id, '用户列表已刷新。', keyboardFor());
        return;
      }
    }
    if (!content.some(k => m[k] != null)) {
      if (m.paid_media || m.invoice || m.story || m.giveaway) await tell(id, '此类消息无法转交，请发送文字或普通媒体。');
      return;
    }
    const args = { from_chat_id: id, message_id: m.message_id, chat_id: owner };
    let target;
    if (admin) {
      const byId = text.match(/^\/unblock\s+(\d{1,16})$/);
      if (byId && Number.isSafeInteger(Number(byId[1]))) {
        const changed = unblock.run(Number(byId[1])).changes;
        await tell(id, changed ? '已解除屏蔽。' : '该 ID 未被屏蔽。', keyboardFor());
        return;
      }
      const hasQuote = Boolean(m.reply_to_message);
      target = find(m.reply_to_message?.message_id);
      if (hasQuote && !target) {
        await tell(id, '引用消息已过期或无法识别，请重新选择访客或引用有效来信。', keyboardFor());
        return;
      }
      if (!hasQuote && !target) {
        const selected = activeGuest.get()?.active_guest;
        const recent = selected ? guestState.get(selected, now() - TTL) : null;
        if (recent?.last_message && !banned.get(selected)) target = { guest: selected, original: recent.last_message };
      }
      if (!target) {
        await tell(id, '未发送。请引用来信，或先从回复键盘选择访客。', keyboardFor());
        return;
      }
      if (text === '/block' || text === '/unblock') {
        const blocking = text === '/block';
        (blocking ? block : unblock).run(target.guest);
        if (blocking) clearBlockedActive.run();
        await tell(id, (blocking ? '已屏蔽访客 ' : '已解除屏蔽 ') + target.guest, keyboardFor(blocking ? null : target.guest));
        return;
      }
      if (banned.get(target.guest)) {
        await tell(id, '未发送。该访客已屏蔽，引用来信发送 /unblock 可解除。');
        return;
      }
      args.chat_id = target.guest;
      args.reply_parameters = { message_id: target.original, allow_sending_without_reply: true };
    } else {
      const quoted = m.reply_to_message?.message_id;
      const context = quoted ? reverse.get(id, quoted, now() - TTL) : latest.get(id, now() - TTL, id, now() - TTL);
      if (context) args.reply_parameters = { message_id: context.ref, allow_sending_without_reply: true };
      args.reply_markup = keyboardFor();
    }
    let copied;
    try {
      copied = await call('copyMessage', args);
    } catch (error) {
      if (error.code === 401) throw error;
      const detail = error.code === 403 ? '对方目前无法接收消息。' :
        error.code === 400 ? '此消息无法转交，试试普通文字或媒体。' : '暂时无法确认送达，请稍后核对。';
      await tell(id, detail);
      return;
    }
    if (copied?.message_id > 0) {
      if (admin) {
        setActive.run(target.guest);
        touchGuestMessage.run(copied.message_id, target.guest);
      } else {
        touchGuestMessage.run(m.message_id, id);
      }
      return admin ? [m.message_id, target.guest, copied.message_id] : [copied.message_id, id, m.message_id];
    }
    await tell(id, '暂时无法确认送达，请稍后核对。');
  }

  // One consumer in update order. Persist the routing key and cursor together.
  async function handle(update) {
    const { owner, offset } = state.get();
    if (!Number.isSafeInteger(update.update_id) || update.update_id < offset) return;
    cleanup();
    let mapping;
    if (update.message) mapping = await deliver(update.message, owner);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (mapping) save.run(...mapping, now());
      advance.run(update.update_id + 1);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { handle, invite, status, cleanup, close: () => db.close() };
}
module.exports = { openRelay };
