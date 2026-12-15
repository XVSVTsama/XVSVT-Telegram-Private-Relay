'use strict';
const { refreshNotification } = require('./webapp.cjs');
const { createArithmeticChallenge } = require('./captcha.cjs');
const { createChallengeToken, hashChallengeToken } = require('./turnstile.cjs');

const HOUR = 3600000;
const CHALLENGE_TTL = 10 * 60 * 1000;
const CHALLENGE_PROMPT_COOLDOWN = 5000;
const TTL = 30 * 24 * HOUR;
const content = ['text', 'photo', 'video', 'animation', 'audio', 'document', 'voice',
  'video_note', 'sticker', 'location', 'venue', 'contact', 'dice', 'poll'];
const adminHelp = '你是管理员。可引用来信回复，也可用回复键盘切换访客后直接发送。引用来信发送 /block 屏蔽，/unblock 解除。发送 /list 显示用户列表。回复关联保留 30 天。';
const guestHelp = '直接发消息即可联系管理员，回复会送到这里。管理员能看到你的昵称、用户名（如有）和 Telegram ID。支持文字、Emoji、照片、视频、GIF、语音、音频、文件、贴纸、视频留言、位置、联系人、骰子和投票。';
const guestVerified = '验证成功。' + guestHelp + '验证前发送的内容不会转交，如已发送请重新发送。';
const ownerHelp = [
  '管理员命令',
  '',
  '【用户列表】',
  '/list 显示用户列表键盘',
  '刷新用户列表 / 隐藏用户列表 / 取消当前用户（键盘按钮）',
  '点键盘上的访客按钮切换当前访客，之后直接发送即发给该访客',
  '',
  '【黑白名单】',
  '/allow <ID|@用户名> 加入白名单（免人机验证）',
  '/unallow <ID|@用户名> 移出白名单',
  '/allowlist 查看白名单',
  '/block <ID|@用户名> 屏蔽访客',
  '/unblock <ID|@用户名> 解除屏蔽',
  '/blocklist 查看黑名单',
  '引用来信发送 /block 屏蔽、/unblock 解除',
  '',
  '【人机验证】',
  '/verify_ttl 查看验证有效期',
  '/verify_ttl <天数> 设置有效期，0 为永久',
  '/unverify <ID|@用户名> 撤销某访客的验证状态',
  '/guest <ID|@用户名> 查询访客状态（黑/白名单、验证与到期时间）',
  '用 @用户名操作前，该用户需先给 Bot 发过消息',
  '',
  '【数据库】',
  '/resetdb 全数据库清理（需再发 /resetdb confirm 确认）',
  '清空访客、消息记录、分组、关联、黑白名单与验证记录，并删除聊天消息，保留管理员绑定',
  '',
  '【其他】',
  '/webapp 打开 Web App 伪聊天界面',
  '/help4owner 本说明',
  '/start、/help 显示管理员说明与用户列表',
  '回复关联保留 30 天',
].join('\n');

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

function messageContent(m) {
  const media = [
    ['photo', Array.isArray(m.photo) ? m.photo.at(-1) : null],
    ['video', m.video], ['animation', m.animation], ['audio', m.audio],
    ['voice', m.voice], ['document', m.document], ['sticker', m.sticker],
    ['video_note', m.video_note],
  ].find(([, value]) => value?.file_id);
  if (media) {
    return { type: media[0], text: m.caption || null, fileId: media[1].file_id };
  }
  if (m.location) return { type: 'location', text: m.location.latitude + ',' + m.location.longitude };
  if (m.venue) return { type: 'venue', text: m.venue.title + ' ' + (m.venue.address || '') };
  if (m.contact) return { type: 'contact', text: [m.contact.first_name, m.contact.last_name, m.contact.phone_number].filter(Boolean).join(' ') };
  if (m.dice) return { type: 'dice', text: m.dice.emoji + ' ' + m.dice.value };
  if (m.poll) return { type: 'poll', text: m.poll.question };
  return { type: 'text', text: m.text || null };
}

function guestUsername(from) {
  return typeof from.username === 'string' ? from.username.slice(0, 64) : null;
}

/**
 * Platform-neutral relay logic. The store supplies persistence and `call`
 * supplies the Telegram Bot API; Node/SQLite and Workers/D1 provide those
 * pieces without duplicating routing behaviour.
 */
function createRelay({ store, call, now = Date.now, botUsername = 'telegrambot', ownerId = null,
  captchaMode = 'local', verificationUrl = '', webAppUrl = '', log = () => {} }) {
  if (captchaMode !== 'local' && captchaMode !== 'off' && captchaMode !== 'turnstile') {
    throw new Error('CAPTCHA_MODE');
  }
  if (captchaMode === 'turnstile' && !/^https:\/\/[a-z0-9.-]+$/.test(verificationUrl)) {
    throw new Error('TURNSTILE_CONFIG');
  }
  verificationUrl = verificationUrl.replace(/\/$/, '');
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
    keyboard.push([{ text: '隐藏用户列表' }]);
    return {
      keyboard,
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: selected ? '发送给当前访客，或切换其他访客' : '点选访客，或回复来信',
    };
  }

  function guestLine(row) {
    const name = row.name ? row.name + ' ' : '';
    const username = row.username ? '@' + row.username + ' ' : '';
    return name + username + '（' + row.id + '）';
  }

  function listText(title, rows) {
    if (!rows.length) return title + '为空。';
    const lines = rows.slice(0, 50).map(guestLine);
    if (rows.length > 50) lines.push('…共 ' + rows.length + ' 人');
    return title + '（' + rows.length + ' 人）：\n' + lines.join('\n');
  }

  function dateText(timestamp) {
    return new Date(timestamp).toISOString().slice(0, 10);
  }

  function buttonGuest(text) {
    return text.match(/^(?:沟通|切换)：.*?（(\d{1,16})）$/)?.[1];
  }

  async function cleanup(force = false) {
    const at = now();
    if (!force && at < nextPurge) return;
    // Claim the slot before awaiting so overlapping callers cannot purge twice.
    nextPurge = at + HOUR;
    await store.cleanup(at - TTL, at);
  }

  async function tell(id, text, replyMarkup) {
    try {
      return await call('sendMessage', { chat_id: id, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
    } catch (error) {
      if (error.code === 401) throw error;
      return null;
    }
  }

  async function promptChallenge(id, prompt) {
    const current = now();
    if (!await store.claimChallengePrompt(id, current, CHALLENGE_PROMPT_COOLDOWN)) return;
    await tell(id, '请完成简单计算以验证你是真人：' + prompt + '（10 分钟内有效）');
  }

  async function promptTurnstile(id) {
    const current = now();
    const previous = await store.getTurnstileChallenge(id, current);
    const token = createChallengeToken();
    const challengeHash = await hashChallengeToken(token);
    const issued = await store.createTurnstileChallenge(
      id, challengeHash, current + CHALLENGE_TTL, current, CHALLENGE_PROMPT_COOLDOWN);
    if (!issued) return;
    const sent = await tell(id, '请先完成 Cloudflare 人机验证，验证后即可发送消息联系管理员（链接 10 分钟内有效）。', {
      inline_keyboard: [[{ text: '开始 Cloudflare 人机验证', url: verificationUrl + '/verify#' + token }]],
    });
    if (Number.isSafeInteger(sent?.message_id)) {
      await store.setTurnstilePromptMessage(id, challengeHash, sent.message_id);
    }
    if (Number.isSafeInteger(previous?.promptMessageId) &&
        previous.promptMessageId !== sent?.message_id) {
      await call('deleteMessage', { chat_id: id, message_id: previous.promptMessageId })
        .catch(() => {});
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
        await tell(id, '管理员绑定成功。' + (webAppUrl
          ? '发送 /webapp 打开访客消息界面，/help4owner 查看命令。' : adminHelp));
      } else {
        await tell(id, '管理员尚未绑定，消息未转交。请稍后再试。');
      }
      return;
    }

    const admin = id === owner;
    const selected = state.active_guest || null;
    if (!admin) {
      const username = guestUsername(m.from);
      if (username && /^[A-Za-z0-9_]{5,32}$/.test(username)) {
        await store.rememberUsername(id, guestName(m.from), username, now());
      }
    }
    if (!admin && captchaMode === 'off') {
      // saveGuest reports false for a blocked guest without writing anything.
      if (!await store.saveGuest(id, guestName(m.from), guestUsername(m.from), now())) return;
    }
    if (!admin && captchaMode === 'turnstile') {
      const ttlDays = state.verify_ttl_days || 0;
      const gate = await store.guestGate(
        id, ttlDays > 0 ? now() - ttlDays * 24 * HOUR : 0);
      if (gate.blocked) return;
      if (gate.allowed || gate.verified) {
        if (!await store.saveGuest(id, guestName(m.from), guestUsername(m.from), now())) return;
      } else {
        const current = now();
        const challenge = await store.getTurnstileChallenge(id, current);
        if (challenge?.verifiedAt) {
          if (!await store.consumeTurnstilePass(id, guestName(m.from), guestUsername(m.from), current)) return;
        } else {
          await promptTurnstile(id);
          return;
        }
      }
    }
    if (!admin && captchaMode === 'local') {
      const gate = await store.guestGate(id);
      if (gate.blocked) return;
      if (gate.allowed) {
        await store.saveGuest(id, guestName(m.from), guestUsername(m.from), now());
      } else if (await store.knownGuest(id, now() - TTL)) {
        await store.saveGuest(id, guestName(m.from), guestUsername(m.from), now());
      } else {
        const challenge = await store.getChallenge(id, now());
        if (challenge?.verifiedAt) {
          if (!await store.consumeVerified(id, now())) return;
          await store.saveGuest(id, guestName(m.from), guestUsername(m.from), now());
        } else if (challenge) {
          if (challenge.attempts >= 5) return;
          if (typeof m.text === 'string' && /^-?\d+$/.test(text)) {
            if (Number(text) === challenge.answer) {
              const verifiedAt = now();
              if (await store.completeChallenge(id, verifiedAt, verifiedAt + HOUR)) {
                await tell(id, '验证通过。现在发送消息即可联系管理员。验证前发送的内容不会转交，如已发送请重新发送。');
              }
              return;
            }
            const attempts = await store.recordChallengeAttempt(id, now());
            if (attempts !== null) {
              await tell(id, attempts >= 5
                ? '答案不正确，尝试次数已用完。请等待本题过期后重新验证。'
                : '答案不正确，还可尝试 ' + (5 - attempts) + ' 次。');
            }
            return;
          }
          const left = Math.min(20, challenge.answer - 1);
          await promptChallenge(id, left + ' + ' + (challenge.answer - left) + ' = ?');
          return;
        } else {
          const generated = createArithmeticChallenge();
          if (await store.createChallengeIfAbsent(id, generated.answer, now() + CHALLENGE_TTL, now())) {
            await promptChallenge(id, generated.prompt);
          }
          return;
        }
      }
    }
    if (/^\/help4owner(?:@[a-zA-Z0-9_]+)?$/i.test(text)) {
      await tell(id, admin ? ownerHelp : guestHelp,
        admin ? await keyboardFor(selected) : undefined);
      return;
    }
    const command = text.match(/^\/(start|help|list)(?:@([a-zA-Z0-9_]+))?(?:\s|$)/i);
    if (command && (!command[2] || command[2].toLowerCase() === botUsername)) {
      if (admin && command[1].toLowerCase() === 'list') {
        await tell(id, '用户列表已显示。', await keyboardFor(selected));
      } else {
        await tell(id, admin ? (webAppUrl
          ? '你是管理员。访客消息在 Web App 中查看与回复，发送 /webapp 打开；命令仍可在此使用，发送 /help4owner 查看。'
          : adminHelp) : guestHelp, admin ? await keyboardFor(selected) : undefined);
      }
      return;
    }

    if (admin) {
      const chosen = buttonGuest(text);
      if (chosen && Number.isSafeInteger(Number(chosen)) &&
          await store.knownGuest(Number(chosen), now() - TTL)) {
        await store.setActive(Number(chosen));
        await tell(id, '已切换到访客 ' + chosen + '。之后直接发送的消息会发给该访客。', await keyboardFor(Number(chosen)));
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
      if (text === '/webapp') {
        if (webAppUrl) {
          await tell(id, '打开 Web App 管理访客消息：', {
            inline_keyboard: [[{ text: '打开访客消息', web_app: { url: webAppUrl } }]],
          });
        } else {
          await reply('Web App 未配置。');
        }
        return;
      }
      if (text === '隐藏用户列表') {
        await tell(id, '用户列表已隐藏。发送 /list 重新显示。', { remove_keyboard: true });
        return;
      }
      const reply = async message => {
        await tell(id, message, await keyboardFor(selected));
      };
      // Owner commands target a guest by numeric ID or @username; the
      // username mapping is refreshed whenever that guest messages.
      const resolveArg = async name => {
        const match = text.match(
          new RegExp('^/' + name + '\\s+(?:(\\d{1,16})|@([A-Za-z0-9_]{5,32}))$'));
        if (!match) return null;
        if (match[1]) {
          const guestId = Number(match[1]);
          return Number.isSafeInteger(guestId) ? { id: guestId, label: String(guestId) } : null;
        }
        const username = match[2].toLowerCase();
        const guestId = await store.findGuestByUsername(username);
        if (!guestId) {
          await reply('未知用户名 @' + match[2] +
            '：该用户需先给 Bot 发过消息，Bot 才能知道对应的 ID。');
          return { unknown: true };
        }
        return { id: guestId, label: '@' + match[2] + '（' + guestId + '）' };
      };
      let target;
      if ((target = await resolveArg('allow')) !== null) {
        if (!target.unknown) {
          await reply(await store.allow(target.id, now())
            ? '已加入白名单：' + target.label + '（免人机验证）'
            : target.label + ' 已在白名单中。');
        }
        return;
      }
      if ((target = await resolveArg('unallow')) !== null) {
        if (!target.unknown) {
          await reply(await store.unallow(target.id)
            ? '已移出白名单：' + target.label
            : target.label + ' 不在白名单中。');
        }
        return;
      }
      if (text === '/allowlist') {
        await reply(listText('白名单', await store.listAllowed()));
        return;
      }
      if ((target = await resolveArg('block')) !== null) {
        if (!target.unknown) {
          await store.block(target.id);
          await tell(id, '已屏蔽访客 ' + target.label,
            await keyboardFor(selected === target.id ? null : selected));
        }
        return;
      }
      if ((target = await resolveArg('unblock')) !== null) {
        if (!target.unknown) {
          await reply(await store.unblock(target.id)
            ? '已解除屏蔽：' + target.label
            : target.label + ' 未被屏蔽。');
        }
        return;
      }
      if (text === '/blocklist') {
        await reply(listText('黑名单', await store.listBlocked()));
        return;
      }
      if (text === '/verify_ttl') {
        const days = state.verify_ttl_days || 0;
        await reply('当前验证有效期：' + (days > 0 ? days + ' 天' : '永久') +
          '。发送 /verify_ttl <天数> 修改，0 为永久。');
        return;
      }
      const ttlMatch = text.match(/^\/verify_ttl\s+(\d{1,5})$/);
      if (ttlMatch) {
        const days = Number(ttlMatch[1]);
        await store.setVerifyTtlDays(days);
        await reply('验证有效期已设为' + (days > 0 ? ' ' + days + ' 天' : '永久') + '。');
        return;
      }
      if ((target = await resolveArg('unverify')) !== null) {
        if (!target.unknown) {
          await reply(await store.unverify(target.id)
            ? '已撤销 ' + target.label + ' 的验证状态，如不在白名单，下次发消息需重新验证。'
            : target.label + ' 没有可撤销的验证状态。');
        }
        return;
      }
      if (text === '/resetdb') {
        await reply('警告：将清空全部访客、消息关联、黑白名单、验证记录与已处理更新，' +
          '当前访客选择和验证有效期一并重置，并删除 Bot 与管理员及各访客聊天中的消息；' +
          '管理员绑定保留。\n确认清理请发送 /resetdb confirm');
        return;
      }
      if (text === '/resetdb confirm') {
        const targets = await store.resetTargets();
        const counts = await store.resetAll();
        const labels = {
          guests: '访客', links: '消息关联', routes: '旧关联', blocked: '黑名单',
          allowlist: '白名单', messages: '消息记录', groups: '分组',
          group_members: '分组成员', read_markers: '已读标记',
          verification_challenges: '算术验证',
          turnstile_challenges: '人机验证', processed_updates: '已处理更新',
        };
        const detail = Object.entries(counts)
          .map(([table, count]) => labels[table] + ' ' + count).join('、');
        // Delete reachable messages in the owner chat and each guest chat by
        // scanning message IDs in batches; IDs beyond the known maximum
        // get a small margin for messages the bot never recorded.
        const chats = [{ chatId: id, maxId: m.message_id },
          ...targets.filter(target => target.chatId !== id)
            .map(target => ({ chatId: target.chatId, maxId: target.maxId + 50 }))];
        for (const chat of chats) {
          const top = Math.min(chat.maxId, 20000);
          for (let start = 1; start <= top; start += 100) {
            const messageIds = Array.from(
              { length: Math.min(100, top - start + 1) }, (_, i) => start + i);
            await call('deleteMessages', { chat_id: chat.chatId, message_ids: messageIds })
              .catch(() => {});
          }
        }
        await tell(id, '全数据库清理完成，已归零：' + detail +
          '。可达的聊天消息已删除。', await keyboardFor(null));
        return;
      }
      if ((target = await resolveArg('guest')) !== null) {
        if (!target.unknown) {
          const info = await store.guestInfo(target.id);
          const days = state.verify_ttl_days || 0;
          const lines = ['访客 ' + target.label];
          if (info?.name) lines.push('昵称：' + info.name +
            (info.username ? ' @' + info.username : ''));
          lines.push('白名单：' + (info?.allowed ? '是' : '否'));
          lines.push('黑名单：' + (info?.blocked ? '是' : '否'));
          if (info?.human_verified_at) {
            lines.push('验证时间：' + dateText(info.human_verified_at));
            lines.push('验证到期：' + (days > 0
              ? dateText(info.human_verified_at + days * 24 * HOUR)
              : '永久'));
          } else {
            lines.push('验证状态：未验证');
          }
          if (info?.last_seen) lines.push('最近活跃：' + dateText(info.last_seen));
          await reply(lines.join('\n'));
        }
        return;
      }
    }

    if (!content.some(key => m[key] != null)) {
      if (m.paid_media || m.invoice || m.story || m.giveaway) {
        await tell(id, '此类消息无法转交，请发送文字、照片等普通消息。');
      }
      return;
    }

    if (!admin && webAppUrl) {
      // Web App mode: guest messages live in the Web App only. The owner
      // chat keeps a single auto-refreshing unread summary notification.
      await store.recordMessage({
        guest: id, direction: 'in', ...messageContent(m),
        guestMessageId: m.message_id, ownerMessageId: null, created: now(),
      });
      await refreshNotification({ store, call, ownerId: owner, webAppUrl })
        .catch(() => {});
      return { touch: [m.message_id, id] };
    }

    const args = { from_chat_id: id, message_id: m.message_id, chat_id: owner };
    let target;
    if (admin) {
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
      if (!admin && error.code === 400 && typeof m.voice?.file_id === 'string' && m.voice.file_id) {
        // Some voice messages cannot be copied; resend by file_id instead.
        try {
          copied = await call('sendVoice', {
            chat_id: args.chat_id,
            voice: m.voice.file_id,
            ...(typeof m.caption === 'string' ? { caption: m.caption } : {}),
            ...(Array.isArray(m.caption_entities) ? { caption_entities: m.caption_entities } : {}),
            ...(args.reply_parameters ? { reply_parameters: args.reply_parameters } : {}),
            ...(args.reply_markup ? { reply_markup: args.reply_markup } : {}),
          });
          log('sendVoice fallback result', copied?.message_id > 0 ? 'accepted' : 'missing_message_id');
        } catch (fallbackError) {
          log('sendVoice fallback error',
            Number.isInteger(fallbackError?.code) ? fallbackError.code : 'TRANSPORT');
          if (fallbackError.code === 401) throw fallbackError;
          const detail = fallbackError.code === 403 ? '对方目前无法接收消息。' :
            fallbackError.code === 400 ? '此消息无法转交，试试发送文字、照片等普通消息。' : '暂时无法确认送达，请稍后核对。';
          await tell(id, detail);
          return;
        }
      } else {
        const detail = error.code === 403 ? '对方目前无法接收消息。' :
          error.code === 400 ? '此消息无法转交，试试发送文字、照片等普通消息。' : '暂时无法确认送达，请稍后核对。';
        await tell(id, detail);
        return;
      }
    }
    if (copied?.message_id > 0) {
      await store.recordMessage({
        guest: admin ? target.guest : id,
        direction: admin ? 'out' : 'in',
        ...messageContent(m),
        guestMessageId: admin ? copied.message_id : m.message_id,
        ownerMessageId: admin ? m.message_id : copied.message_id,
        created: now(),
      }).catch(() => {});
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

module.exports = { createRelay, TTL, HOUR, guestVerified, messageContent };
