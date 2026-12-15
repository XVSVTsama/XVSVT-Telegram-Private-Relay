'use strict';

const SEND_METHODS = {
  text: ['sendMessage', 'text'],
  photo: ['sendPhoto', 'photo'],
  video: ['sendVideo', 'video'],
  animation: ['sendAnimation', 'animation'],
  audio: ['sendAudio', 'audio'],
  voice: ['sendVoice', 'voice'],
  document: ['sendDocument', 'document'],
  sticker: ['sendSticker', 'sticker'],
  video_note: ['sendVideoNote', 'video_note'],
};

async function hmac(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign(
    'HMAC', cryptoKey, new TextEncoder().encode(data)));
}

function hex(bytes) {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Telegram Web App initData validation:
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
async function validateInitData(initData, botToken, now = Date.now()) {
  if (typeof initData !== 'string' || !initData || initData.length > 8192) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()]
    .sort(([a], [b]) => a < b ? -1 : 1)
    .map(([key, value]) => key + '=' + value).join('\n');
  const secret = await hmac(new TextEncoder().encode('WebAppData'), botToken);
  if (hex(await hmac(secret, check)) !== hash) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || now / 1000 - authDate > 86400) return null;
  try {
    const user = JSON.parse(params.get('user') || 'null');
    return user && Number.isSafeInteger(user.id) ? user : null;
  } catch {
    return null;
  }
}

function json(payload, status = 200) {
  return Response.json(payload, {
    status,
    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

const intList = value => Array.isArray(value)
  ? [...new Set(value.filter(item => Number.isSafeInteger(item) && item > 0))].slice(0, 1000)
  : [];

async function handleWebApp(request, {
  store, call, botToken, ownerId, webAppUrl = '', now = Date.now, fetchImpl = fetch,
}) {
  const url = new URL(request.url);
  if (url.pathname === '/app') {
    if (request.method !== 'GET') return json({ ok: false }, 405);
    return new Response(webAppPage(), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }
  if (!url.pathname.startsWith('/app/api/')) return null;
  const user = await validateInitData(
    request.headers.get('x-init-data') || '', botToken, now());
  if (!user || user.id !== ownerId) return json({ ok: false, error: 'unauthorized' }, 401);

  const body = request.method === 'POST' &&
      (request.headers.get('content-type') || '').includes('application/json')
    ? await request.json().catch(() => null) : null;
  const route = url.pathname.slice('/app/api/'.length);

  try {
    if (route === 'state' && request.method === 'GET') {
      const [guests, groups, members, state] = await Promise.all([
        store.webGuests(), store.listGroups(), store.listGroupMembers(), store.getState(),
      ]);
      return json({
        ok: true, guests, groups, members,
        verifyTtlDays: state.verify_ttl_days || 0, now: now(),
      });
    }
    if (route === 'messages' && request.method === 'GET') {
      const guest = Number(url.searchParams.get('guest'));
      const before = Number(url.searchParams.get('before')) || null;
      if (!Number.isSafeInteger(guest)) return json({ ok: false }, 400);
      return json({ ok: true, messages: await store.listMessages(guest, before, 100) });
    }
    if (route === 'since' && request.method === 'GET') {
      const guest = Number(url.searchParams.get('guest'));
      const after = Number(url.searchParams.get('after')) || 0;
      if (!Number.isSafeInteger(guest)) return json({ ok: false }, 400);
      return json({ ok: true, messages: await store.messagesSince(guest, after) });
    }
    if (route === 'file' && request.method === 'GET') {
      const fileId = url.searchParams.get('file_id') || '';
      if (!/^[A-Za-z0-9_-]{10,256}$/.test(fileId)) return json({ ok: false }, 400);
      const file = await call('getFile', { file_id: fileId });
      if (!file?.file_path) return json({ ok: false }, 404);
      const upstream = await fetchImpl(
        'https://api.telegram.org/file/bot' + botToken + '/' + file.file_path,
        { redirect: 'manual' });
      if (!upstream.ok) return json({ ok: false }, 502);
      return new Response(upstream.body, {
        headers: {
          'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (!body && route !== 'upload') return json({ ok: false }, 400);

    if (route === 'read') {
      await store.markRead(body.guest, body.upToId || 0);
      await refreshNotification({ store, call, ownerId, webAppUrl }).catch(() => {});
      return json({ ok: true });
    }
    if (route === 'send' || route === 'upload') {
      let guest, type, text, fileId, caption, sent;
      if (route === 'send') {
        ({ guest, type = 'text', text, fileId, caption } = body);
        const method = SEND_METHODS[type];
        if (!Number.isSafeInteger(guest) || !method) return json({ ok: false }, 400);
        const payload = { chat_id: guest, [method[1]]: type === 'text' ? text : fileId };
        if (caption && type !== 'text' && type !== 'sticker' && type !== 'video_note') {
          payload.caption = caption;
        }
        sent = await call(method[0], payload);
      } else {
        guest = Number(url.searchParams.get('guest'));
        type = url.searchParams.get('type') || 'document';
        caption = url.searchParams.get('caption') || null;
        const method = SEND_METHODS[type];
        const form = await request.formData().catch(() => null);
        const file = form?.get('file');
        if (!Number.isSafeInteger(guest) || !method || !file) return json({ ok: false }, 400);
        const upload = new FormData();
        upload.append('chat_id', String(guest));
        upload.append(method[1], file, file.name || 'file');
        if (caption && type !== 'sticker' && type !== 'video_note') {
          upload.append('caption', caption);
        }
        const response = await fetchImpl(
          'https://api.telegram.org/bot' + botToken + '/' + method[0],
          { method: 'POST', body: upload, redirect: 'manual' });
        const result = await response.json().catch(() => null);
        if (!result?.ok) return json({ ok: false, error: 'send_failed' }, 502);
        sent = result.result;
        const media = sent[type] && (Array.isArray(sent[type]) ? sent[type].at(-1) : sent[type]);
        fileId = media?.file_id || null;
        text = caption;
      }
      const id = await store.recordMessage({
        guest, direction: 'out', type,
        text: type === 'text' ? text : (caption || text || null),
        fileId: fileId || null,
        guestMessageId: sent?.message_id || null,
        ownerMessageId: null, created: now(),
      });
      if (sent?.message_id) await store.touchGuestMessage(guest, sent.message_id);
      const messages = await store.getMessagesByIds([id]);
      return json({ ok: true, message: messages[0] || null });
    }
    if (route === 'delete') {
      const ids = intList(body.ids);
      const records = await store.getMessagesByIds(ids);
      for (const record of records) {
        if (record.guest_message_id) {
          await call('deleteMessage',
            { chat_id: record.guest, message_id: record.guest_message_id }).catch(() => {});
        }
        if (record.owner_message_id) {
          await call('deleteMessage',
            { chat_id: ownerId, message_id: record.owner_message_id }).catch(() => {});
        }
      }
      await store.deleteMessageRecords(ids);
      await refreshNotification({ store, call, ownerId, webAppUrl }).catch(() => {});
      return json({ ok: true, deleted: records.length });
    }
    if (route === 'export') {
      const byId = new Map();
      for (const record of await store.getMessagesByIds(intList(body.messageIds))) {
        byId.set(record.id, record);
      }
      const guestIds = new Set(intList(body.guestIds));
      const groupIds = intList(body.groupIds);
      if (groupIds.length) {
        for (const member of await store.listGroupMembers()) {
          if (groupIds.includes(member.group_id)) guestIds.add(member.guest);
        }
      }
      for (const record of await store.getMessagesForGuests([...guestIds])) {
        byId.set(record.id, record);
      }
      const records = [...byId.values()]
        .sort((a, b) => a.created - b.created || a.id - b.id).slice(0, 500);
      if (!records.length) return json({ ok: false, error: 'empty' }, 400);
      await call('sendMessage', {
        chat_id: ownerId,
        text: '导出 ' + records.length + ' 条消息（' +
          new Date(now()).toISOString().slice(0, 16).replace('T', ' ') + '）',
      }).catch(() => {});
      let sentCount = 0;
      for (const record of records) {
        let done = false;
        if (record.guest_message_id) {
          done = await call('copyMessage', {
            chat_id: ownerId, from_chat_id: record.guest,
            message_id: record.guest_message_id,
          }).then(() => true).catch(() => false);
        }
        if (!done) {
          const method = SEND_METHODS[record.type] || SEND_METHODS.text;
          const payload = { chat_id: ownerId };
          if (record.type === 'text' || !record.file_id) {
            payload.text = record.text || '[' + record.type + ']';
            done = await call('sendMessage', payload).then(() => true).catch(() => false);
          } else {
            payload[method[1]] = record.file_id;
            if (record.text && record.type !== 'sticker' && record.type !== 'video_note') {
              payload.caption = record.text;
            }
            done = await call(method[0], payload).then(() => true).catch(() => false);
          }
        }
        if (done) sentCount++;
      }
      return json({ ok: true, exported: sentCount, total: records.length });
    }
    if (route === 'groups') {
      if (body.action === 'create') {
        const id = await store.createGroup(
          String(body.name || '').slice(0, 32) || '新分组',
          String(body.icon || '').slice(0, 8), String(body.color || '').slice(0, 16), now());
        return json({ ok: true, id });
      }
      if (body.action === 'update') {
        await store.updateGroup(body.id, String(body.name || '').slice(0, 32),
          String(body.icon || '').slice(0, 8), String(body.color || '').slice(0, 16));
        return json({ ok: true });
      }
      if (body.action === 'delete') {
        await store.deleteGroup(body.id);
        return json({ ok: true });
      }
      if (body.action === 'reorder') {
        await store.reorderGroups(intList(body.ids));
        return json({ ok: true });
      }
      if (body.action === 'member') {
        await store.setGroupMember(body.groupId, body.guest, !!body.member);
        return json({ ok: true });
      }
      return json({ ok: false }, 400);
    }
    if (route === 'admin') {
      const guest = body.guest;
      if (body.action === 'allow') await store.allow(guest, now());
      else if (body.action === 'unallow') await store.unallow(guest);
      else if (body.action === 'block') await store.block(guest);
      else if (body.action === 'unblock') await store.unblock(guest);
      else if (body.action === 'unverify') await store.unverify(guest);
      else if (body.action === 'ttl') {
        await store.setVerifyTtlDays(Math.max(0, Math.min(36500, body.days | 0)));
      } else if (body.action === 'reset') {
        if (body.confirm !== true) return json({ ok: false, error: 'confirm' }, 400);
        const targets = await store.resetTargets();
        const counts = await store.resetAll();
        for (const chat of [{ chatId: ownerId, maxId: 0 }, ...targets]) {
          const top = Math.min(chat.maxId + 50, 20000);
          for (let start = 1; start <= top; start += 100) {
            const messageIds = Array.from(
              { length: Math.min(100, top - start + 1) }, (_, i) => start + i);
            await call('deleteMessages',
              { chat_id: chat.chatId, message_ids: messageIds }).catch(() => {});
          }
        }
        return json({ ok: true, counts });
      } else return json({ ok: false }, 400);
      return json({ ok: true });
    }
    return json({ ok: false }, 404);
  } catch (error) {
    return json({ ok: false, error: 'server' }, 500);
  }
}

const PAGE = "<!doctype html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no\">\n<title>访客消息</title>\n<script src=\"https://telegram.org/js/telegram-web-app.js\"></script>\n<style>\n:root{--bg:var(--tg-theme-bg-color,#fff);--text:var(--tg-theme-text-color,#000);\n--hint:var(--tg-theme-hint-color,#8a8a8e);--link:var(--tg-theme-link-color,#2481cc);\n--btn:var(--tg-theme-button-color,#2481cc);--btn-text:var(--tg-theme-button-text-color,#fff);\n--sec:var(--tg-theme-secondary-bg-color,#efeff4);--out:#e1ffc7;--in:#fff;\n--line:rgba(127,127,127,.16);--shadow:0 8px 32px rgba(0,0,0,.18)}\n@media(prefers-color-scheme:dark){:root{--out:#2b5278;--in:#182533;--sec:#0e1621}}\n*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}\nbody{font:15px/1.45 -apple-system,system-ui,\"Segoe UI\",sans-serif;background:var(--sec);color:var(--text);height:100dvh;display:flex;flex-direction:column;overflow:hidden}\nheader{background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(14px);padding:12px 16px calc(10px);display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--line);z-index:3}\nheader h1{font-size:19px;font-weight:700;flex:1;letter-spacing:.2px}\nbutton{border:0;background:var(--sec);color:var(--text);border-radius:10px;padding:7px 13px;font-size:14px;cursor:pointer;transition:transform .08s,opacity .15s}\nbutton:active{transform:scale(.96);opacity:.85}\nbutton.primary{background:var(--btn);color:var(--btn-text);font-weight:600}\nbutton.danger{background:#ff3b30;color:#fff}\n.icon-btn{width:36px;height:36px;border-radius:50%;padding:0;font-size:17px;display:grid;place-items:center;flex:none}\n#searchbar{padding:10px 14px 4px;background:var(--bg)}\n#search{width:100%;border:0;border-radius:12px;background:var(--sec);color:var(--text);padding:9px 14px;font:inherit;outline:none}\n#search::placeholder{color:var(--hint)}\n#tabs{display:flex;gap:7px;overflow-x:auto;padding:10px 14px;background:var(--bg);scrollbar-width:none;border-bottom:1px solid var(--line)}\n#tabs::-webkit-scrollbar{display:none}\n.tab{white-space:nowrap;border-radius:999px;padding:6px 14px;background:var(--sec);font-size:14px}\n.tab.on{background:var(--btn);color:var(--btn-text);font-weight:600}\n.tab .n{background:#ff3b30;color:#fff;border-radius:999px;padding:0 6px;font-size:12px;margin-left:5px;font-weight:700}\n#list{flex:1;overflow-y:auto;background:var(--bg)}\n.guest{display:flex;gap:13px;padding:11px 16px;align-items:center;cursor:pointer;position:relative}\n.guest:active{background:var(--sec)}\n.guest::after{content:\"\";position:absolute;left:77px;right:0;bottom:0;border-bottom:1px solid var(--line)}\n.avatar{width:52px;height:52px;border-radius:50%;color:#fff;display:grid;place-items:center;font-size:20px;font-weight:600;flex:none}\n.guest .main{flex:1;min-width:0}\n.guest .name{font-weight:600;font-size:16px;display:flex;gap:6px;align-items:center;white-space:nowrap;overflow:hidden}\n.guest .preview{color:var(--hint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px;margin-top:1px}\n.guest .side{text-align:right;color:var(--hint);font-size:12px;display:flex;flex-direction:column;align-items:flex-end;gap:5px}\n.badge{background:#34c759;color:#fff;border-radius:999px;padding:1px 8px;font-size:12px;font-weight:700;min-width:22px;text-align:center}\n.flag{font-size:11px;font-weight:500;border:1px solid var(--line);color:var(--hint);border-radius:999px;padding:1px 7px}\n#chat{position:fixed;inset:0;background:var(--sec);display:none;flex-direction:column;z-index:5}\n#chat.open{display:flex;animation:slide .22s ease}\n@keyframes slide{from{transform:translateX(36px);opacity:.4}to{transform:none;opacity:1}}\n#chat header h1{font-size:17px}\n#msgs{flex:1;overflow-y:auto;padding:14px 12px;display:flex;flex-direction:column;gap:5px}\n.day{align-self:center;background:rgba(127,127,127,.28);color:#fff;border-radius:999px;padding:3px 12px;font-size:12px;margin:10px 0 6px}\n.bubble{max-width:min(80%,520px);padding:8px 12px 6px;border-radius:18px 18px 18px 6px;background:var(--in);align-self:flex-start;box-shadow:0 1px 2px rgba(0,0,0,.12);word-break:break-word}\n.bubble.out{background:var(--out);align-self:flex-end;border-radius:18px 18px 6px 18px}\n.bubble.sel{outline:2px solid var(--btn);outline-offset:1px}\n.bubble img,.bubble video{max-width:100%;border-radius:12px;display:block}\n.bubble audio{max-width:240px}\n.bubble .time{font-size:11px;color:var(--hint);text-align:right;margin-top:3px}\n#composer{display:flex;gap:8px;padding:9px 10px calc(9px + env(safe-area-inset-bottom));background:var(--bg);align-items:flex-end;border-top:1px solid var(--line)}\n#composer textarea{flex:1;border:1px solid var(--line);border-radius:22px;padding:10px 15px;font:inherit;resize:none;max-height:120px;background:var(--bg);color:var(--text);outline:none}\n#sendBtn{border-radius:999px;padding:10px 18px}\n#selbar{display:none;gap:8px;padding:9px 12px;background:var(--bg);align-items:center;border-bottom:1px solid var(--line)}\n#selbar.open{display:flex}\n#selCount{flex:1;font-weight:600}\n.modal{position:fixed;inset:0;background:rgba(0,0,0,.45);display:none;align-items:flex-end;justify-content:center;z-index:9}\n.modal.open{display:flex}\n.sheet{background:var(--bg);width:min(100vw,560px);max-height:88dvh;overflow-y:auto;border-radius:22px 22px 0 0;padding:10px 20px calc(20px + env(safe-area-inset-bottom));box-shadow:var(--shadow);animation:up .22s ease}\n@keyframes up{from{transform:translateY(40px);opacity:.5}to{transform:none;opacity:1}}\n.sheet::before{content:\"\";display:block;width:40px;height:5px;border-radius:999px;background:var(--line);margin:2px auto 14px}\n.sheet h2{font-size:17px;margin-bottom:12px}\n.sheet label{display:flex;gap:10px;align-items:center;padding:9px 0;font-size:15px}\n.sheet input[type=checkbox]{width:20px;height:20px;accent-color:var(--btn)}\n.sheet input[type=text],.sheet input[type=number]{width:100%;padding:11px 13px;border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--text);font:inherit;outline:none}\n.row{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}\n.grow{display:flex;gap:7px;align-items:center;padding:9px 0;border-bottom:1px solid var(--line)}\n.grow .grow-main{flex:1;font-weight:500}\n.empty{padding:56px 24px;text-align:center;color:var(--hint);line-height:1.7}\n</style>\n</head>\n<body>\n<header><h1>访客消息</h1><button id=\"exportBtn\">导出</button><button id=\"adminBtn\">管理</button></header>\n<div id=\"searchbar\"><input id=\"search\" type=\"search\" placeholder=\"搜索访客、用户名或 ID\"></div>\n<div id=\"tabs\"></div>\n<div id=\"list\"><div class=\"empty\">加载中…</div></div>\n\n<div id=\"chat\">\n  <header><button id=\"backBtn\" class=\"icon-btn\">‹</button><h1 id=\"chatTitle\"></h1>\n    <button id=\"selectBtn\">选择</button><button id=\"opsBtn\">操作</button></header>\n  <div id=\"selbar\"><span id=\"selCount\"></span>\n    <button id=\"selExport\">导出所选</button>\n    <button id=\"selDelete\" class=\"danger\">删除所选</button>\n    <button id=\"selCancel\">取消</button></div>\n  <div id=\"msgs\"></div>\n  <div id=\"composer\">\n    <button id=\"attachBtn\" class=\"icon-btn\">＋</button>\n    <input type=\"file\" id=\"fileInput\" hidden>\n    <textarea id=\"input\" rows=\"1\" placeholder=\"发送给访客…\"></textarea>\n    <button id=\"sendBtn\" class=\"primary\">发送</button>\n  </div>\n</div>\n\n<div class=\"modal\" id=\"modal\"><div class=\"sheet\" id=\"sheet\"></div></div>\n\n<script>\nconst tg = window.Telegram?.WebApp;\ntg?.ready(); tg?.expand();\nconst initData = tg?.initData || '';\nlet state = { guests: [], groups: [], members: [], verifyTtlDays: 0 };\nlet tab = 'all', current = null, messages = [], selecting = false, query = '';\nconst selected = new Set();\nconst $ = id => document.getElementById(id);\nconst esc = s => String(s ?? '').replace(/[&<>\"']/g, c =>\n  ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nasync function api(path, body) {\n  const res = await fetch('/app/api/' + path, {\n    method: body ? 'POST' : 'GET',\n    headers: { 'x-init-data': initData,\n      ...(body ? { 'content-type': 'application/json' } : {}) },\n    body: body ? JSON.stringify(body) : undefined,\n  });\n  const data = await res.json().catch(() => ({}));\n  if (!res.ok || data.ok === false) throw new Error(data.error || res.status);\n  return data;\n}\nfunction fmtTime(ts) {\n  if (!ts) return '';\n  const d = new Date(ts), today = new Date();\n  return d.toDateString() === today.toDateString()\n    ? d.toTimeString().slice(0, 5) : (d.getMonth() + 1) + '/' + d.getDate();\n}\nfunction preview(g) {\n  if (!g.last_type) return '暂无消息';\n  const label = { photo:'[照片]', video:'[视频]', animation:'[GIF]', voice:'[语音]',\n    audio:'[音频]', document:'[文件]', sticker:'[贴纸]', video_note:'[视频留言]',\n    location:'[位置]', venue:'[地点]', contact:'[联系人]', dice:'[骰子]', poll:'[投票]' }[g.last_type];\n  return label ? label + ' ' + (g.last_text || '') : (g.last_text || '');\n}\nfunction memberOf(groupId, guest) {\n  return state.members.some(m => m.group_id === groupId && m.guest === guest);\n}\nfunction visibleGuests() {\n  return state.guests.filter(g => {\n    if (query && !(g.name || '').toLowerCase().includes(query) &&\n        !(g.username || '').toLowerCase().includes(query) &&\n        !String(g.id).includes(query)) return false;\n    if (tab === 'all') return true;\n    if (tab === 'unread') return g.unread > 0;\n    if (tab === 'allow') return g.allowed;\n    if (tab === 'block') return g.blocked;\n    if (tab === 'verified') return !!g.human_verified_at;\n    return memberOf(Number(tab), g.id);\n  });\n}\nfunction renderTabs() {\n  const unread = state.guests.reduce((n, g) => n + (g.unread || 0), 0);\n  const tabs = [['all','全部',unread],['unread','未读',0],['allow','白名单',0],\n    ['block','黑名单',0],['verified','已验证',0],\n    ...state.groups.map(g => [String(g.id), (g.icon ? g.icon + ' ' : '') + g.name,\n      state.guests.filter(x => memberOf(g.id, x.id))\n        .reduce((n, x) => n + (x.unread || 0), 0)])];\n  $('tabs').innerHTML = tabs.map(([key, name, n]) =>\n    '<button class=\"tab' + (tab === key ? ' on' : '') + '\" data-tab=\"' + key + '\">' +\n    esc(name) + (n ? '<span class=\"n\">' + n + '</span>' : '') + '</button>').join('') +\n    '<button class=\"tab\" id=\"groupManage\">分组管理</button>';\n  document.querySelectorAll('[data-tab]').forEach(el =>\n    el.onclick = () => { tab = el.dataset.tab; renderTabs(); renderList(); });\n  $('groupManage').onclick = groupSheet;\n}\nfunction renderList() {\n  const guests = visibleGuests();\n  $('list').innerHTML = guests.length ? guests.map(g =>\n    '<div class=\"guest\" data-guest=\"' + g.id + '\">' +\n    '<div class=\"avatar\" style=\"background:linear-gradient(135deg,hsl(' + (g.id % 360) +\n    ',65%,55%),hsl(' + ((g.id + 70) % 360) + ',65%,45%))\">' +\n    esc((g.name || '?').slice(0, 1)) + '</div>' +\n    '<div class=\"main\"><div class=\"name\">' + esc(g.name || g.id) +\n    (g.allowed ? '<span class=\"flag\">白名单</span>' : '') +\n    (g.blocked ? '<span class=\"flag\">已屏蔽</span>' : '') +\n    (g.human_verified_at ? '<span class=\"flag\">已验证</span>' : '') + '</div>' +\n    '<div class=\"preview\">' + esc(preview(g)) + '</div></div>' +\n    '<div class=\"side\"><div>' + fmtTime(g.last_created || g.last_seen) + '</div>' +\n    (g.unread ? '<span class=\"badge\">' + g.unread + '</span>' : '') + '</div></div>'\n  ).join('') : '<div class=\"empty\">暂无访客</div>';\n  document.querySelectorAll('[data-guest]').forEach(el =>\n    el.onclick = () => openChat(Number(el.dataset.guest)));\n}\nasync function refresh() {\n  try {\n    state = await api('state');\n    renderTabs(); renderList();\n    if (current) {\n      const after = messages.length ? messages[messages.length - 1].id : 0;\n      const data = await api('since?guest=' + current + '&after=' + after);\n      if (data.messages.length) {\n        messages.push(...data.messages); renderMessages(true); markRead();\n      }\n    }\n  } catch (e) {\n    $('list').innerHTML = '<div class=\"empty\">无法加载：' + esc(e.message) +\n      '<br>请从 Bot 内打开本页面。</div>';\n  }\n}\nasync function openChat(guest) {\n  current = guest; selecting = false; selected.clear(); updateSelBar();\n  const g = state.guests.find(x => x.id === guest);\n  $('chatTitle').textContent = (g?.name || guest) + (g?.username ? ' @' + g.username : '');\n  $('chat').classList.add('open');\n  const data = await api('messages?guest=' + guest);\n  messages = data.messages;\n  renderMessages(); markRead();\n}\nfunction markRead() {\n  if (current && messages.length) {\n    api('read', { guest: current, upToId: messages[messages.length - 1].id })\n      .then(() => refresh()).catch(() => {});\n  }\n}\nconst fileUrls = new Map();\nasync function loadFile(el, fileId) {\n  if (fileUrls.has(fileId)) { el.src = fileUrls.get(fileId); return; }\n  const res = await fetch('/app/api/file?file_id=' + encodeURIComponent(fileId),\n    { headers: { 'x-init-data': initData } });\n  if (!res.ok) return;\n  const url = URL.createObjectURL(await res.blob());\n  fileUrls.set(fileId, url); el.src = url;\n}\nfunction renderMessages(keepScroll) {\n  const box = $('msgs');\n  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;\n  let lastDay = '';\n  box.innerHTML = messages.map(m => {\n    const day = new Date(m.created).toLocaleDateString();\n    const sep = day === lastDay ? '' : '<div class=\"day\">' + day + '</div>';\n    lastDay = day;\n    let body = '';\n    if (m.file_id && m.type === 'photo') body = '<img data-file=\"' + esc(m.file_id) + '\">';\n    else if (m.file_id && ['video','animation','video_note'].includes(m.type))\n      body = '<video controls data-file=\"' + esc(m.file_id) + '\"></video>';\n    else if (m.file_id && ['voice','audio'].includes(m.type))\n      body = '<audio controls data-file=\"' + esc(m.file_id) + '\"></audio>';\n    else if (m.file_id && m.type === 'sticker')\n      body = '<img data-file=\"' + esc(m.file_id) + '\" style=\"width:120px\">';\n    else if (m.file_id) body = '<div>[' + esc(m.type) + ']</div>';\n    if (m.text) body += '<div>' + esc(m.text) + '</div>';\n    return sep + '<div class=\"bubble ' + (m.direction === 'out' ? 'out' : '') +\n      (selected.has(m.id) ? ' sel' : '') + '\" data-msg=\"' + m.id + '\">' + body +\n      '<div class=\"time\">' + fmtTime(m.created) + '</div></div>';\n  }).join('') || '<div class=\"empty\">暂无消息记录</div>';\n  box.querySelectorAll('[data-file]').forEach(el => loadFile(el, el.dataset.file));\n  box.querySelectorAll('[data-msg]').forEach(el => el.onclick = () => {\n    if (!selecting) return;\n    const id = Number(el.dataset.msg);\n    selected.has(id) ? selected.delete(id) : selected.add(id);\n    el.classList.toggle('sel'); updateSelBar();\n  });\n  if (!keepScroll || nearBottom) box.scrollTop = box.scrollHeight;\n}\nfunction updateSelBar() {\n  $('selbar').classList.toggle('open', selecting);\n  $('selCount').textContent = '已选 ' + selected.size + ' 条';\n}\n$('backBtn').onclick = () => { $('chat').classList.remove('open'); current = null; refresh(); };\n$('selectBtn').onclick = () => { selecting = true; updateSelBar(); };\n$('selCancel').onclick = () => { selecting = false; selected.clear(); updateSelBar(); renderMessages(true); };\n$('selDelete').onclick = async () => {\n  if (!selected.size || !confirm('删除所选消息？记录与真实聊天消息同步删除。')) return;\n  await api('delete', { ids: [...selected] });\n  messages = messages.filter(m => !selected.has(m.id));\n  selected.clear(); selecting = false; updateSelBar(); renderMessages(true); refresh();\n};\n$('selExport').onclick = async () => {\n  if (!selected.size) return;\n  const r = await api('export', { messageIds: [...selected] });\n  alert('已导出 ' + r.exported + '/' + r.total + ' 条到管理员聊天');\n};\n$('sendBtn').onclick = async () => {\n  const text = $('input').value.trim();\n  if (!text || !current) return;\n  $('input').value = '';\n  const r = await api('send', { guest: current, type: 'text', text });\n  if (r.message) { messages.push(r.message); renderMessages(); }\n  refresh();\n};\n$('attachBtn').onclick = () => $('fileInput').click();\n$('fileInput').onchange = async () => {\n  const file = $('fileInput').files[0];\n  if (!file || !current) return;\n  const type = file.type.startsWith('image/gif') ? 'animation'\n    : file.type.startsWith('image/') ? 'photo'\n    : file.type.startsWith('video/') ? 'video'\n    : file.type.startsWith('audio/') ? 'audio' : 'document';\n  const form = new FormData();\n  form.append('file', file);\n  const res = await fetch('/app/api/upload?guest=' + current + '&type=' + type,\n    { method: 'POST', headers: { 'x-init-data': initData }, body: form });\n  const r = await res.json().catch(() => ({}));\n  if (r.message) { messages.push(r.message); renderMessages(); }\n  $('fileInput').value = ''; refresh();\n};\nfunction sheet(html) { $('sheet').innerHTML = html; $('modal').classList.add('open'); }\nfunction closeSheet() { $('modal').classList.remove('open'); }\n$('modal').onclick = e => { if (e.target === $('modal')) closeSheet(); };\n\n$('opsBtn').onclick = () => {\n  const g = state.guests.find(x => x.id === current);\n  if (!g) return;\n  sheet('<h2>' + esc(g.name || g.id) + '</h2>' +\n    '<div>ID：' + g.id + (g.username ? ' @' + esc(g.username) : '') + '</div>' +\n    '<div>验证：' + (g.human_verified_at ? new Date(g.human_verified_at).toLocaleDateString() : '未验证') + '</div>' +\n    '<div class=\"row\">' +\n    '<button data-op=\"' + (g.allowed ? 'unallow' : 'allow') + '\">' + (g.allowed ? '移出白名单' : '加入白名单') + '</button>' +\n    '<button data-op=\"' + (g.blocked ? 'unblock' : 'block') + '\">' + (g.blocked ? '解除屏蔽' : '屏蔽') + '</button>' +\n    '<button data-op=\"unverify\">撤销验证</button></div>' +\n    '<h2 style=\"margin-top:16px\">所属分组</h2>' +\n    state.groups.map(gr => '<label><input type=\"checkbox\" data-member=\"' + gr.id + '\"' +\n      (memberOf(gr.id, g.id) ? ' checked' : '') + '> ' + esc((gr.icon || '') + ' ' + gr.name) + '</label>').join('') +\n    '<div class=\"row\"><button onclick=\"closeSheet()\">关闭</button></div>');\n  document.querySelectorAll('[data-op]').forEach(el => el.onclick = async () => {\n    await api('admin', { action: el.dataset.op, guest: current });\n    closeSheet(); refresh();\n  });\n  document.querySelectorAll('[data-member]').forEach(el => el.onchange = async () => {\n    await api('groups', { action: 'member', groupId: Number(el.dataset.member),\n      guest: current, member: el.checked });\n    refresh();\n  });\n};\n\nfunction groupSheet() {\n  sheet('<h2>分组管理</h2>' +\n    state.groups.map((g, i) =>\n      '<div class=\"grow\"><span>' + esc(g.icon || '📁') + '</span>' +\n      '<span class=\"grow-main\">' + esc(g.name) + '</span>' +\n      '<button data-up=\"' + i + '\">↑</button><button data-down=\"' + i + '\">↓</button>' +\n      '<button data-edit=\"' + g.id + '\">编辑</button>' +\n      '<button data-del=\"' + g.id + '\" class=\"danger\">删除</button></div>').join('') +\n    '<div class=\"row\"><input type=\"text\" id=\"newGroup\" placeholder=\"新分组名称\" style=\"flex:1\">' +\n    '<button id=\"addGroup\" class=\"primary\">新建</button></div>' +\n    '<div class=\"row\"><button onclick=\"closeSheet()\">关闭</button></div>');\n  $('addGroup').onclick = async () => {\n    await api('groups', { action: 'create', name: $('newGroup').value });\n    await refresh(); groupSheet();\n  };\n  document.querySelectorAll('[data-del]').forEach(el => el.onclick = async () => {\n    if (!confirm('删除该分组？访客不会被删除。')) return;\n    await api('groups', { action: 'delete', id: Number(el.dataset.del) });\n    await refresh(); groupSheet();\n  });\n  document.querySelectorAll('[data-edit]').forEach(el => el.onclick = async () => {\n    const g = state.groups.find(x => x.id === Number(el.dataset.edit));\n    const name = prompt('分组名称', g.name); if (name === null) return;\n    const icon = prompt('图标（可空）', g.icon || ''); if (icon === null) return;\n    const color = prompt('颜色（可空）', g.color || ''); if (color === null) return;\n    await api('groups', { action: 'update', id: g.id, name, icon, color });\n    await refresh(); groupSheet();\n  });\n  const move = async (i, d) => {\n    const ids = state.groups.map(g => g.id);\n    const j = i + d; if (j < 0 || j >= ids.length) return;\n    [ids[i], ids[j]] = [ids[j], ids[i]];\n    await api('groups', { action: 'reorder', ids });\n    await refresh(); groupSheet();\n  };\n  document.querySelectorAll('[data-up]').forEach(el => el.onclick = () => move(Number(el.dataset.up), -1));\n  document.querySelectorAll('[data-down]').forEach(el => el.onclick = () => move(Number(el.dataset.down), 1));\n}\n\n$('exportBtn').onclick = () => {\n  sheet('<h2>导出到管理员聊天</h2><div>按分组</div>' +\n    state.groups.map(g => '<label><input type=\"checkbox\" data-eg=\"' + g.id + '\"> ' +\n      esc((g.icon || '') + ' ' + g.name) + '</label>').join('') +\n    '<div style=\"margin-top:10px\">按用户</div>' +\n    state.guests.map(g => '<label><input type=\"checkbox\" data-eu=\"' + g.id + '\"> ' +\n      esc(g.name || g.id) + (g.username ? ' @' + esc(g.username) : '') + '</label>').join('') +\n    '<div class=\"row\"><button id=\"doExport\" class=\"primary\">导出</button>' +\n    '<button onclick=\"closeSheet()\">取消</button></div>');\n  $('doExport').onclick = async () => {\n    const groupIds = [...document.querySelectorAll('[data-eg]:checked')].map(el => Number(el.dataset.eg));\n    const guestIds = [...document.querySelectorAll('[data-eu]:checked')].map(el => Number(el.dataset.eu));\n    if (!groupIds.length && !guestIds.length) return alert('请先选择');\n    const r = await api('export', { groupIds, guestIds });\n    closeSheet(); alert('已导出 ' + r.exported + '/' + r.total + ' 条到管理员聊天');\n  };\n};\n\n$('adminBtn').onclick = () => {\n  sheet('<h2>管理员操作</h2>' +\n    '<label>验证有效期（天，0 为永久）</label>' +\n    '<input type=\"number\" id=\"ttl\" value=\"' + state.verifyTtlDays + '\">' +\n    '<div class=\"row\"><button id=\"saveTtl\" class=\"primary\">保存有效期</button></div>' +\n    '<h2 style=\"margin-top:18px\">全数据库清理</h2>' +\n    '<div>清空全部数据并删除聊天消息，保留管理员绑定。</div>' +\n    '<div class=\"row\"><button id=\"resetDb\" class=\"danger\">全库重置</button>' +\n    '<button onclick=\"closeSheet()\">关闭</button></div>');\n  $('saveTtl').onclick = async () => {\n    await api('admin', { action: 'ttl', days: Number($('ttl').value) || 0 });\n    closeSheet(); refresh(); alert('已保存');\n  };\n  $('resetDb').onclick = async () => {\n    if (!confirm('确定全库重置？数据与聊天消息都会删除。')) return;\n    if (!confirm('再次确认：此操作不可恢复。')) return;\n    await api('admin', { action: 'reset', confirm: true });\n    closeSheet(); $('chat').classList.remove('open'); current = null; refresh();\n    alert('清理完成');\n  };\n};\n\n$('search').oninput = e => { query = e.target.value.trim().toLowerCase(); renderList(); };\nrefresh();\nsetInterval(refresh, 3000);\n</script>\n</body>\n</html>\n";

// One summary notification in the owner chat, edited in place as unread
// counts change and deleted once everything is read, mirroring how
// Telegram itself clears unread badges.
async function refreshNotification({ store, call, ownerId, webAppUrl }) {
  const summary = await store.unreadSummary();
  const existing = await store.getNotificationId();
  if (!summary.length) {
    if (existing) {
      await call('deleteMessage', { chat_id: ownerId, message_id: existing })
        .catch(() => {});
      await store.setNotificationId(null);
    }
    return;
  }
  const total = summary.reduce((count, row) => count + row.unread, 0);
  const lines = summary.slice(0, 10).map(row =>
    '• ' + (row.name || row.id) + (row.username ? ' @' + row.username : '') +
    '（' + row.unread + ' 条未读）');
  if (summary.length > 10) lines.push('• 等 ' + summary.length + ' 位访客');
  const payload = {
    chat_id: ownerId,
    text: '🔔 ' + total + ' 条未读访客消息\n' + lines.join('\n'),
    ...(webAppUrl ? {
      reply_markup: {
        inline_keyboard: [[{ text: '打开访客消息', web_app: { url: webAppUrl } }]],
      },
    } : {}),
  };
  if (existing) {
    const edited = await call('editMessageText',
      { ...payload, message_id: existing }).then(() => true).catch(() => false);
    if (edited) return;
    await call('deleteMessage', { chat_id: ownerId, message_id: existing })
      .catch(() => {});
  }
  const sent = await call('sendMessage', payload).catch(() => null);
  await store.setNotificationId(sent?.message_id || null);
}

function webAppPage() {
  return PAGE;
}

module.exports = { handleWebApp, validateInitData, webAppPage, refreshNotification };
