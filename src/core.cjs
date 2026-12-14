'use strict';

const HOUR = 3600000;
const TTL = 30 * 24 * HOUR;
const content = ['text', 'photo', 'video', 'animation', 'audio', 'document', 'voice',
  'video_note', 'sticker', 'location', 'venue', 'contact', 'dice', 'poll'];
const adminHelp = '你是管理员。可引用来信回复，也可用回复键盘切换访客后直接发送。引用来信发送 /block 屏蔽，/unblock 解除。回复关联保留 30 天。';
const guestHelp = '直接发消息即可联系管理员，回复会送到这里。管理员能看到你的昵称和 Telegram ID。支持文字、照片、语音和文件。';

async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function inviteCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function guestName(from) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ')
    .replace(/[\p{C}\s]+/gu, ' ').trim();
  return Array.from(name || '访客').slice(0, 24).join('');
}

function guestUsername(from) {
  return typeof from.username === 'string' ? from.username.slice(0, 64) : null;
}

/**
 * Platform-neutral relay logic. The store supplies persistence and `call`
 * supplies the Telegram Bot API; Node/SQLite and Workers/D1 provide those
 * pieces without duplicating routing behaviour.
 */
function createRelay({ store, call, now = Date.now, botUsername = 'telegrambot', ownerId = null }) {
  botUsername = String(botUsername).replace(/^@/, '').trim().toLowerCase();
  if (!/^[a-z0-9_]{5,32}$/.test(botUsername)) throw new Error('USERNAME');
  if (ownerId !== null && (!Number.isSafeInteger(ownerId) || ownerId <= 0)) throw new Error('OWNER');
  let nextPurge = 0;

  async function invite() {
    if (ownerId !== null) throw new Error('ALREADY_BOUND');
    const code = inviteCode();
    if (!await store.createInvite(await digest(code), now() + HOUR)) throw new Error('ALREADY_BOUND');
    return code;
  }

  async function status() {
    const state = await store.getState();
    return {
      bound: !!(ownerId ?? state.owner),
      offset: state.offset || 0,
      inviteExpires: state.expires || null,
      activeGuest: state.active_guest || null,
    };
  }

  async function keyboardFor(selected) {
    const rows = await store.listGuests(now() - TTL);
    const keyboard = rows.map(row => {
      const suffix = (row.username ? ' @' + row.username : '') + '（' + row.id + '）';
      const prefix = '沟通：';
      return [{ text: prefix + Array.from(row.name).slice(0, Math.max(1, 64 - Array.from(prefix + suffix).length)).join('') + suffix }];
    });
    keyboard.push(selected ? [{ text: '刷新用户列表' }, { text: '取消当前用户' }] : [{ text: '刷新用户列表' }]);
    return {
      keyboard,
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: selected ? '发送给当前访客，或切换其他访客' : '点选访客，或回复来信',
    };
  }

  function buttonGuest(text) {
    return text.match(/^(?:沟通|切换)：.*?（(\d{1,16})）$/)?.[1];
  }

  async function cleanup(force = false) {
    const at = now();
    if (!force && at < nextPurge) return;
    // Claim the slot before awaiting so overlapping callers cannot purge twice.
    nextPurge = at + HOUR;
    await store.cleanup(at - TTL);
  }

  async function tell(id, text, replyMarkup) {
    try {
      await call('sendMessage', { chat_id: id, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
    } catch (error) {
      if (error.code === 401) throw error;
    }
  }

  async function deliver(m, owner, state) {
    if (m.chat?.type !== 'private' || !Number.isSafeInteger(m.from?.id) || m.from.id <= 0 ||
        m.from.id !== m.chat.id || m.from.is_bot || !Number.isSafeInteger(m.message_id)) return;
    const id = m.chat.id;
    const text = m.text?.trim() || '';
    if (!owner) {
      const start = text.match(/^\/start(?:@([a-zA-Z0-9_]+))?\s+([a-zA-Z0-9_-]{32})$/i);
      const usernameMatches = start && (!start[1] || start[1].toLowerCase() === botUsername);
      if (usernameMatches && await store.claimInvite(id, await digest(start[2]), now())) {
        await tell(id, '管理员绑定成功。' + adminHelp);
      } else {
        await tell(id, '暂未开放收件，消息未转交。请稍后再试。');
      }
      return;
    }

    const admin = id === owner;
    const selected = state.active_guest || null;
    // saveGuest reports false for a blocked guest without writing anything.
    if (!admin && !await store.saveGuest(id, guestName(m.from), guestUsername(m.from), now())) return;
    const command = text.match(/^\/(start|help)(?:@([a-zA-Z0-9_]+))?(?:\s|$)/i);
    if (command && (!command[2] || command[2].toLowerCase() === botUsername)) {
      await tell(id, admin ? adminHelp : guestHelp, admin ? await keyboardFor(selected) : undefined);
      return;
    }

    if (admin) {
      const chosen = buttonGuest(text);
      if (chosen && Number.isSafeInteger(Number(chosen)) &&
          await store.knownGuest(Number(chosen), now() - TTL)) {
        await store.setActive(Number(chosen));
        await tell(id, '已切换到访客 ' + chosen + '。之后直接发送的文字会发给该访客。', await keyboardFor(Number(chosen)));
        return;
      }
      if (/^(?:沟通|切换)：/.test(text)) {
        await tell(id, '该访客按钮已失效或不可用，请刷新用户列表后重新选择。', await keyboardFor(selected));
        return;
      }
      if (text === '取消当前用户') {
        await store.setActive(null);
        await tell(id, '已取消当前访客。请引用来信，或从回复键盘选择访客。', await keyboardFor(null));
        return;
      }
      if (text === '刷新用户列表') {
        await tell(id, '用户列表已刷新。', await keyboardFor(selected));
        return;
      }
    }

    if (!content.some(key => m[key] != null)) {
      if (m.paid_media || m.invoice || m.story || m.giveaway) {
        await tell(id, '此类消息无法转交，请发送文字或普通媒体。');
      }
      return;
    }

    const args = { from_chat_id: id, message_id: m.message_id, chat_id: owner };
    let target;
    if (admin) {
      const byId = text.match(/^\/unblock\s+(\d{1,16})$/);
      if (byId && Number.isSafeInteger(Number(byId[1]))) {
        const changed = await store.unblock(Number(byId[1]));
        await tell(id, changed ? '已解除屏蔽。' : '该 ID 未被屏蔽。', await keyboardFor(selected));
        return;
      }
      const hasQuote = Boolean(m.reply_to_message);
      target = hasQuote ? await store.findRoute(m.reply_to_message.message_id, now() - TTL) : null;
      if (hasQuote && !target) {
        await tell(id, '引用消息已过期或无法识别，请重新选择访客或引用有效来信。', await keyboardFor(selected));
        return;
      }
      if (!target && selected) {
        const recent = await store.guestState(selected, now() - TTL);
        if (recent?.last_message) target = { guest: selected, original: recent.last_message };
      }
      if (!target) {
        await tell(id, '未发送。请引用来信，或先从回复键盘选择访客。', await keyboardFor(selected));
        return;
      }
      if (text === '/block' || text === '/unblock') {
        const blocking = text === '/block';
        if (blocking) await store.block(target.guest);
        else await store.unblock(target.guest);
        await tell(
          id,
          (blocking ? '已屏蔽访客 ' : '已解除屏蔽 ') + target.guest,
          await keyboardFor(blocking ? null : target.guest),
        );
        return;
      }
      if (target.blocked) {
        await tell(id, '未发送。该访客已屏蔽，引用来信发送 /unblock 可解除。');
        return;
      }
      args.chat_id = target.guest;
      args.reply_parameters = { message_id: target.original, allow_sending_without_reply: true };
    } else {
      const quoted = m.reply_to_message?.message_id;
      const context = quoted
        ? await store.findReverse(id, quoted, now() - TTL)
        : await store.latestRef(id, now() - TTL);
      if (context) args.reply_parameters = { message_id: context.ref, allow_sending_without_reply: true };
      args.reply_markup = await keyboardFor(selected);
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
      // Link, active guest, and last-message updates commit with the update
      // claim in one store batch instead of three separate round trips.
      return admin
        ? { mapping: [m.message_id, target.guest, copied.message_id], active: target.guest, touch: [copied.message_id, target.guest] }
        : { mapping: [copied.message_id, id, m.message_id], touch: [m.message_id, id] };
    }
    await tell(id, '暂时无法确认送达，请稍后核对。');
  }

  async function handle(update) {
    if (!Number.isSafeInteger(update?.update_id)) return;
    // beginUpdate claims the update before delivery (D1) or checks the
    // polling offset (Node), and returns the state either way.
    const state = await store.beginUpdate(update.update_id, now());
    if (!state) return;
    let delivered = false;
    try {
      await cleanup();
      const result = update.message
        ? await deliver(update.message, ownerId ?? state.owner, state)
        : undefined;
      delivered = true;
      await store.commitUpdate(update.update_id, result, now());
    } catch (error) {
      // Release the claim only when delivery did not complete, so a retry
      // can redeliver. If delivery completed but committing failed, keeping
      // the claim makes the retry a no-op instead of a duplicate message.
      if (!delivered) await store.releaseUpdate(update.update_id).catch(() => {});
      throw error;
    }
  }

  return { handle, invite, status, cleanup };
}

module.exports = { createRelay, TTL, HOUR };
