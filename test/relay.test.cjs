'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openRelay } = require('../src/relay.cjs');
const { makeApi, checkBot } = require('../src/telegram.cjs');
const username = 'examplebot';

test('Telegram explicit retry_after is honored once, and copy requests carry no token in the body', async () => {
  const waits = [];
  let requests = 0;
  const call = makeApi('dummy-secret', async (url, options) => {
    assert.equal(url, 'https://api.telegram.org/botdummy-secret/copyMessage');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { message_id: 71 });
    ++requests;
    return Response.json(requests > 1 ? { ok: true, result: { message_id: 72 } } :
      { ok: false, error_code: 429, parameters: { retry_after: 2 } }, {status: requests > 1 ? 200 : 429});
  }, async ms => waits.push(ms));
  assert.equal((await call('copyMessage', { message_id: 71 })).message_id, 72);
  assert.deepEqual(waits, [2000]);
  assert.equal(requests, 2);
});

test('an ambiguous network failure never resends copyMessage or exposes credentials', async () => {
  let calls = 0;
  const call = makeApi('dummy-secret', async url => { calls++; throw new Error(url); });
  await assert.rejects(call('copyMessage', {}), e => e.code === 0 && !e.stack.includes('dummy-secret'));
  assert.equal(calls, 1);
  const fail = makeApi('dummy-secret', async () => Response.json({ok: false, error_code: 403, description: 'dummy-secret'}));
  await assert.rejects(fail('sendMessage', {}), e => e.code === 403 && !e.stack.includes('dummy-secret'));
});

test('wrong bot identity and pre-existing webhook stop startup without changing remote state', async () => {
  const id = 9000123456;
  const bot = {is_bot: true, id, username};
  await assert.rejects(checkBot(async () => ({...bot, username: 'wrong'}), id, username), /IDENTITY/);
  await assert.rejects(checkBot(async () => bot, id + 1, username), /IDENTITY/);
  const called = [];
  await assert.rejects(checkBot(async name => {
    called.push(name);
    return name === 'getMe' ? bot : { url: 'https://invalid.example' };
  }, id, username), /WEBHOOK/);
  assert.deepEqual(called, ['getMe', 'getWebhookInfo']);
});

const owner = 10123456789, a = 202, b = 303;
function mock(t, persistent = false, botName = username, options = { captchaMode: 'off' }) {
  let now = 1797000000000;
  let next = 1, outgoing = 900;
  const calls = [];
  const dir = persistent && fs.mkdtempSync(path.join(os.tmpdir(), 'pm-relay-'));
  const file = dir ? path.join(dir, 'test.db') : ':memory:';
  const api = async (method, body) => {
    calls.push({ method, ...body });
    if (api.reject && method === 'copyMessage') throw api.reject;
    return { message_id: ++outgoing };
  };
  const create = () => openRelay(file, api, () => now, botName, options);
  let relay = create();
  t.after(() => {
    relay.close();
    if (dir && path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('pm-relay-')) {
      fs.rmSync(dir, { recursive: true });
    }
  });
  function message(id, text, reply, extra = {}) {
    const m = { message_id: next + 10, chat: { type: 'private', id },
      from: { id, first_name: 'guest' }, text, ...extra };
    if (reply) m.reply_to_message = { message_id: reply };
    return { update_id: next++, message: m };
  }
  const send = (...args) => relay.handle(message(...args));
  return {
    get relay() { return relay; }, get lastId() { return outgoing; },
    get last() { return calls.at(-1); }, calls, api, send, message,
    async bind() { await send(owner, '/start ' + relay.invite()); calls.length = 0; },
    restart() { relay.close(); relay = create(); }, advance(ms) { now += ms; },
  };
}

test('an invite only binds the configured bot username and the first valid user', async t => {
  const ctx = mock(t);
  const key = ctx.relay.invite();
  await ctx.send(owner, '/start@other_examplebot ' + key);
  assert.equal(ctx.relay.status().bound, false);
  await ctx.send(owner, '/start@EXAMPLEBOT ' + key);
  assert.equal(ctx.relay.status().bound, true);
  await ctx.send(a, '/start ' + key);
  assert.equal(ctx.relay.status().bound, true);
});

test('first visitor cannot claim ownership, invites expire and can only be redeemed once', async t => {
  const ctx = mock(t);
  const old = ctx.relay.invite();
  assert.match(old, /^[A-Za-z0-9_-]{30,64}$/);
  await ctx.send(a, '/start');
  await ctx.send(a, '/start invalid');
  assert.equal(ctx.relay.status().bound, false);
  ctx.advance(3600001);
  await ctx.send(a, '/start ' + old);
  assert.equal(ctx.relay.status().bound, false);
  const key = ctx.relay.invite();
  await ctx.send(a, '/start ' + key, null, { chat: { type: 'group', id: -1 } });
  assert.equal(ctx.relay.status().bound, false);
  await ctx.send(owner, '/start ' + key);
  assert.equal(ctx.relay.status().bound, true);
  assert.throws(() => ctx.relay.invite());
  await ctx.send(a, '/start ' + key);
  await ctx.send(a, 'hi');
  assert.equal(ctx.last.chat_id, owner);
  assert.equal(ctx.last.method, 'copyMessage');
});

test('text, sticker, audio and photo are copied, interleaved replies use the exact visitor ID', async t => {
  const ctx = mock(t);
  await ctx.bind();
  const first = ctx.message(a, '这是 A', null, { from: { id: a, first_name: '甲', username: 'test_a' } });
  await ctx.relay.handle(first);
  const cardA = ctx.lastId;
  assert.equal(ctx.last.message_id, first.message.message_id);
  assert.equal(ctx.last.from_chat_id, a);
  assert.equal(ctx.last.reply_markup.resize_keyboard, true);
  assert.match(ctx.last.reply_markup.keyboard[0][0].text, /202/);
  const second = ctx.message(b, undefined, null, { photo: [{}] });
  await ctx.relay.handle(second);
  const cardB = ctx.lastId;
  await ctx.send(owner, undefined, cardA, { voice: {} });
  assert.equal(ctx.last.chat_id, a);
  assert.equal(ctx.last.from_chat_id, owner);
  assert.equal(ctx.last.reply_parameters.message_id, first.message.message_id);
  assert.equal(ctx.last.reply_markup, undefined);
  await ctx.send(owner, undefined, cardB, { sticker: {} });
  assert.equal(ctx.last.chat_id, b);
  assert.equal(ctx.last.reply_parameters.message_id, second.message.message_id);
  assert.deepEqual(ctx.calls.map(c => c.method), Array(4).fill('copyMessage'));
});

test('never fall back to most recent participant and ignore non-private updates', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'inbound');
  const original = ctx.lastId;
  await ctx.send(owner, 'unrelated');
  await ctx.send(owner, 'wrong', 654321);
  await ctx.send(b, 'guest replying', original);
  await ctx.send(b, 'group', null, { chat: { type: 'supergroup', id: -777 } });
  await ctx.send(a, 'channel sender', null, { from: { id: b } });
  await ctx.send(a, undefined, null, { pinned_message: {} });
  assert.equal(ctx.calls.filter(c => c.method === 'copyMessage').length, 2);
  assert.ok(ctx.calls.every(c => c.chat_id === owner));
});

test('blocking, unblocking and guest selection stay owner-only', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'hello');
  const ref = ctx.lastId;
  const button = ctx.last.reply_markup.keyboard.flat().find(item => item.text.includes('（202）'));
  await ctx.send(a, button.text);
  assert.equal(ctx.last.chat_id, owner);
  await ctx.send(owner, button.text);
  assert.match(ctx.last.text, /202/);
  const send = (id, text, reply) => ctx.relay.handle({ ...ctx.message(id, text, reply), update_id: ctx.relay.status().offset });
  await send(owner, '/block', ref);
  await send(a, 'blocked');
  await send(owner, 'blocked reply', ref);
  assert.equal(ctx.calls.filter(c => c.method === 'copyMessage').length, 2);
  await send(owner, '/unblock', ref);
  await send(a, 'allowed');
  assert.equal(ctx.last.from_chat_id, a);
  assert.equal(ctx.calls.filter(c => c.method === 'copyMessage').length, 3);
});

test('after restart retain binding, offset and reply mappings without message contents, expire at 30 days', async t => {
  const ctx = mock(t, true);
  await ctx.bind();
  const input = ctx.message(a, 'private-marker-c72b744');
  await ctx.relay.handle(input);
  const ref = ctx.lastId;
  ctx.restart();
  assert.equal(ctx.relay.status().bound, true);
  assert.equal(ctx.relay.status().offset, input.update_id + 1);
  await ctx.relay.handle(input);
  assert.equal(ctx.calls.length, 1);
  await ctx.send(owner, 'yes', ref);
  assert.equal(ctx.last.chat_id, a);
  ctx.advance(30 * 86400000 + 1);
  await ctx.send(owner, 'expired', ref);
  assert.equal(ctx.last.method, 'sendMessage');
  assert.equal(ctx.last.chat_id, owner);
});

test('a failed delivery notifies only the sender, and the next conversation still works', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'hello');
  const id = ctx.lastId;
  ctx.api.reject = Object.assign(new Error('private output'), { code: 403 });
  await ctx.send(owner, 'answer', id);
  assert.equal(ctx.last.method, 'sendMessage');
  assert.equal(ctx.last.chat_id, owner);
  assert.doesNotMatch(ctx.last.text, /private output/);
  ctx.api.reject = null;
  await ctx.send(b, 'hi');
  assert.equal(ctx.last.from_chat_id, b);
});

test('native replies preserve the exact opposite message across both visitors and restart', async t => {
  const ctx = mock(t, true);
  await ctx.bind();
  const first = ctx.message(a, 'first A');
  await ctx.relay.handle(first);
  const ownerA = ctx.lastId;
  const other = ctx.message(b, 'first B');
  await ctx.relay.handle(other);
  const ownerB = ctx.lastId;
  const answerA = ctx.message(owner, 'answer A', ownerA);
  await ctx.relay.handle(answerA);
  const guestA = ctx.lastId;
  assert.equal(ctx.last.reply_parameters.message_id, first.message.message_id);
  const answerB = ctx.message(owner, 'answer B', ownerB);
  await ctx.relay.handle(answerB);
  const guestB = ctx.lastId;
  ctx.restart();
  const followA = ctx.message(a, undefined, guestA, { voice: {} });
  await ctx.relay.handle(followA);
  const receivedA = ctx.lastId;
  assert.equal(ctx.last.chat_id, owner);
  assert.equal(ctx.last.reply_parameters.message_id, answerA.message.message_id);
  assert.equal(ctx.last.reply_parameters.allow_sending_without_reply, true);
  await ctx.send(b, 'follow B', guestB);
  assert.equal(ctx.last.reply_parameters.message_id, answerB.message.message_id);
  await ctx.send(owner, 'third A', receivedA);
  assert.equal(ctx.last.chat_id, a);
  assert.equal(ctx.last.reply_parameters.message_id, followA.message.message_id);
});

test('a visitor quoting their own message also keeps the native reply context', async t => {
  const ctx = mock(t);
  await ctx.bind();
  const first = ctx.message(a, 'own message');
  await ctx.relay.handle(first);
  const mirrored = ctx.lastId;
  await ctx.send(a, 'correction', first.message.message_id);
  assert.equal(ctx.last.reply_parameters.message_id, mirrored);
});

test('unquoted visitor follow-ups reply within that visitor conversation only', async t => {
  const ctx = mock(t);
  await ctx.bind();
  const first = ctx.message(a, 'A first');
  await ctx.relay.handle(first);
  assert.equal(ctx.last.reply_parameters, undefined);
  const mirrored = ctx.lastId;
  await ctx.send(b, 'B first');
  assert.equal(ctx.last.reply_parameters, undefined);
  await ctx.send(a, 'A more');
  assert.equal(ctx.last.reply_parameters.message_id, mirrored);
  const lastA = ctx.lastId;
  const answer = ctx.message(owner, 'A answer', lastA, { message_id: 10000 });
  await ctx.relay.handle(answer);
  const guestAnswer = ctx.lastId;
  await ctx.send(b, 'B more');
  await ctx.send(a, 'A last');
  assert.equal(ctx.last.reply_parameters.message_id, answer.message.message_id);
  await ctx.send(owner, 'reply to my answer', answer.message.message_id);
  assert.equal(ctx.last.chat_id, a);
  assert.equal(ctx.last.reply_parameters.message_id, guestAnswer);
});

test('visitor reply IDs never resolve through another visitor or unrelated bot messages', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'A inbound');
  const mirrored = ctx.lastId;
  await ctx.send(owner, 'A answer', mirrored);
  const guestAnswer = ctx.lastId;
  await ctx.send(b, 'B inbound');
  await ctx.send(b, 'cannot reference A', guestAnswer);
  assert.equal(ctx.last.chat_id, owner);
  assert.equal(ctx.last.from_chat_id, b);
  assert.equal(ctx.last.reply_parameters, undefined);
  await ctx.send(a, 'unknown quote', 7654321);
  assert.equal(ctx.last.reply_parameters, undefined);
});

test('old database routes still accept administrator replies without inventing reverse links', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-relay-'));
  const file = path.join(dir, 'legacy.db');
  const legacy = new DatabaseSync(file);
  legacy.exec('CREATE TABLE routes (ref INTEGER PRIMARY KEY, guest INTEGER, original INTEGER, created INTEGER)');
  legacy.prepare('INSERT INTO routes VALUES(?,?,?,?)').run(700, a, 55, Date.now());
  legacy.prepare('INSERT INTO routes VALUES(?,?,?,?)').run(701, a, 55, Date.now());
  legacy.close();
  const calls = [];
  let update = 1, outgoing = 900;
  const relay = openRelay(file, async (method, body) => { calls.push({method, ...body}); return {message_id: ++outgoing}; }, Date.now, username, { captchaMode: 'off' });
  t.after(() => {
    relay.close();
    if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('pm-relay-')) fs.rmSync(dir, {recursive: true});
  });
  const send = (id, msg, text, reply) => relay.handle({update_id: update++, message: {
    message_id: msg, chat: {type: 'private', id}, from: {id, first_name: 'test'}, text,
    ...(reply ? {reply_to_message: {message_id: reply}} : {})
  }});
  await send(owner, 1000, '/start ' + relay.invite());
  await send(owner, 1001, 'legacy answer', 700);
  assert.equal(calls.at(-1).reply_parameters.message_id, 55);
  const copied = outgoing;
  await send(a, 56, 'legacy old quote', 55);
  assert.equal(calls.at(-1).reply_parameters, undefined);
  await send(a, 57, 'new quote', copied);
  assert.equal(calls.at(-1).reply_parameters.message_id, 1001);
});

test('expired quoted messages are relayed without a stale or unrelated reply', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'old');
  const id = ctx.lastId;
  await ctx.send(owner, 'answer', id);
  const guestAnswer = ctx.lastId;
  ctx.advance(30 * 86400000 + 1);
  await ctx.send(a, 'new after expiry', guestAnswer);
  assert.equal(ctx.last.chat_id, owner);
  assert.equal(ctx.last.reply_parameters, undefined);
});

test('expired admin quotes are rejected even when another guest is selected', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'old A');
  const oldOwnerMessage = ctx.lastId;
  ctx.advance(30 * 86400000 - 100);
  await ctx.send(b, 'recent B');
  const buttonB = ctx.last.reply_markup.keyboard.flat().find(button => button.text.includes('（303）'));
  await ctx.send(owner, buttonB.text);
  assert.equal(ctx.relay.status().activeGuest, b);
  ctx.advance(101);
  await ctx.send(owner, 'reply to expired A', oldOwnerMessage);
  assert.equal(ctx.last.method, 'sendMessage');
  assert.equal(ctx.last.chat_id, owner);
  assert.match(ctx.last.text, /引用消息已过期或无法识别/);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 2);
});

test('Reply Keyboard lists recent guests and direct admin text follows the selected guest', async t => {
  const ctx = mock(t, true);
  await ctx.bind();
  const firstA = ctx.message(a, 'A first');
  await ctx.relay.handle(firstA);
  const cardA = ctx.lastId;
  await ctx.send(b, 'B first');
  const keyboard = ctx.last.reply_markup;
  assert.equal(keyboard.resize_keyboard, true);
  assert.equal(keyboard.is_persistent, true);
  const buttonA = keyboard.keyboard.flat().find(button => button.text.includes('（202）'));
  assert.ok(buttonA);
  await ctx.send(owner, buttonA.text);
  assert.equal(ctx.last.method, 'sendMessage');
  assert.match(ctx.last.text, /202/);
  assert.equal(ctx.last.reply_markup.is_persistent, true);
  await ctx.send(owner, '直接发给 A');
  assert.equal(ctx.last.method, 'copyMessage');
  assert.equal(ctx.last.chat_id, a);
  assert.equal(ctx.last.reply_parameters.message_id, firstA.message.message_id);
  const previousReply = ctx.lastId;
  ctx.restart();
  await ctx.send(owner, '重启后仍发给 A');
  assert.equal(ctx.last.chat_id, a);
  assert.equal(ctx.last.reply_parameters.message_id, previousReply);
  await ctx.send(owner, '取消当前用户');
  assert.match(ctx.last.text, /取消/);
  await ctx.send(owner, '没有引用不能发送');
  assert.equal(ctx.last.method, 'sendMessage');
});

test('stale blocked guest buttons are rejected instead of sent to the active guest', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'A first');
  const cardA = ctx.lastId;
  await ctx.send(b, 'B first');
  const buttons = ctx.last.reply_markup.keyboard.flat();
  const buttonA = buttons.find(button => button.text.includes('（202）'));
  const buttonB = buttons.find(button => button.text.includes('（303）'));
  await ctx.send(owner, buttonB.text);
  assert.equal(ctx.relay.status().activeGuest, b);
  await ctx.send(owner, '/block', cardA);
  assert.equal(ctx.relay.status().activeGuest, b);
  await ctx.send(owner, buttonA.text);
  assert.equal(ctx.last.method, 'sendMessage');
  assert.equal(ctx.last.chat_id, owner);
  assert.match(ctx.last.text, /按钮已失效|不可用/);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 2);
});

test('Reply Keyboard excludes blocked guests and cannot select them', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'A first');
  const cardA = ctx.lastId;
  await ctx.send(b, 'B first');
  const buttonA = ctx.last.reply_markup.keyboard.flat().find(button => button.text.includes('（202）'));
  await ctx.send(owner, '/block', cardA);
  await ctx.send(owner, '刷新用户列表');
  assert.ok(ctx.last.reply_markup.keyboard.flat().every(button => !button.text.includes('（202）')));
  await ctx.send(owner, buttonA.text);
  assert.equal(ctx.last.method, 'sendMessage');
  assert.match(ctx.last.text, /按钮已失效|不可用/);
});

test('local arithmetic verification gates new guests until answered', async t => {
  const ctx = mock(t, false, username, { captchaMode: 'local' });
  await ctx.bind();
  await ctx.send(a, 'hello');
  assert.equal(ctx.last.method, 'sendMessage');
  assert.equal(ctx.last.chat_id, a);
  const prompt = ctx.last.text.match(/(\d+) \+ (\d+) = \?/);
  assert.ok(prompt, ctx.last.text);
  const answer = Number(prompt[1]) + Number(prompt[2]);
  await ctx.send(a, String(answer + 1));
  assert.match(ctx.last.text, /答案不正确/);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 0);
  await ctx.send(a, String(answer));
  assert.match(ctx.last.text, /验证通过/);
  await ctx.send(a, 'hello again');
  assert.equal(ctx.last.method, 'copyMessage');
  assert.equal(ctx.last.chat_id, owner);
  await ctx.send(a, 'direct now');
  assert.equal(ctx.last.method, 'copyMessage');
  assert.equal(ctx.last.chat_id, owner);
});

test('guest voice falls back to sendVoice when copyMessage is rejected', async t => {
  const ctx = mock(t);
  await ctx.bind();
  ctx.api.reject = Object.assign(new Error('TELEGRAM_400'), { code: 400 });
  await ctx.send(a, undefined, undefined, { voice: { file_id: 'voice-file' } });
  assert.equal(ctx.last.method, 'sendVoice');
  assert.equal(ctx.last.chat_id, owner);
  assert.equal(ctx.last.voice, 'voice-file');
});

test('admin can hide the guest list keyboard and bring it back with /list', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'hello');
  assert.ok(ctx.last.reply_markup.keyboard.flat()
    .some(button => button.text === '隐藏用户列表'));
  await ctx.send(owner, '隐藏用户列表');
  assert.equal(ctx.last.method, 'sendMessage');
  assert.deepEqual(ctx.last.reply_markup, { remove_keyboard: true });
  await ctx.send(owner, '/list');
  assert.equal(ctx.last.method, 'sendMessage');
  assert.ok(ctx.last.reply_markup.keyboard.flat()
    .some(button => button.text.includes('（202）')));
});

test('owner manages allowlist, blocklist, verify ttl and owner help', async t => {
  const ctx = mock(t, false, username, {
    captchaMode: 'turnstile', verificationUrl: 'https://relay.example.com',
  });
  await ctx.bind();
  await ctx.send(a, 'hello');
  assert.match(ctx.last.text, /人机验证/);
  await ctx.send(owner, '/allow ' + a);
  assert.match(ctx.last.text, /已加入白名单/);
  await ctx.send(a, 'direct');
  assert.equal(ctx.last.method, 'copyMessage');
  await ctx.send(owner, '/allowlist');
  assert.match(ctx.last.text, /白名单（1 人）/);
  assert.match(ctx.last.text, /（202）/);
  await ctx.send(owner, '/block ' + a);
  assert.match(ctx.last.text, /已屏蔽访客 202/);
  const callsBefore = ctx.calls.length;
  await ctx.send(a, 'blocked despite allowlist');
  assert.equal(ctx.calls.length, callsBefore);
  await ctx.send(owner, '/blocklist');
  assert.match(ctx.last.text, /黑名单（1 人）/);
  await ctx.send(owner, '/unblock ' + a);
  assert.match(ctx.last.text, /已解除屏蔽/);
  await ctx.send(owner, '/unallow ' + a);
  assert.match(ctx.last.text, /已移出白名单/);
  ctx.advance(6000);
  await ctx.send(a, 'verify again');
  assert.match(ctx.calls.at(-2).text, /人机验证/);
  assert.equal(ctx.last.method, 'deleteMessage');
  await ctx.send(owner, '/verify_ttl');
  assert.match(ctx.last.text, /当前验证有效期：永久/);
  await ctx.send(owner, '/verify_ttl 30');
  assert.match(ctx.last.text, /已设为 30 天/);
  await ctx.send(owner, '/verify_ttl');
  assert.match(ctx.last.text, /当前验证有效期：30 天/);
  await ctx.send(owner, '/guest ' + a);
  assert.match(ctx.last.text, /白名单：否/);
  assert.match(ctx.last.text, /验证状态：未验证/);
  await ctx.send(owner, '/unverify ' + a);
  assert.match(ctx.last.text, /没有可撤销/);
  await ctx.send(owner, '/help4owner');
  assert.match(ctx.last.text, /【黑白名单】/);
  assert.match(ctx.last.text, /\/verify_ttl <天数>/);
  await ctx.send(a, '/help4owner');
  assert.doesNotMatch(ctx.last.text || '', /管理员命令/);
});

test('owner commands resolve @username, refreshed when the guest messages', async t => {
  const ctx = mock(t, false, username, {
    captchaMode: 'turnstile', verificationUrl: 'https://relay.example.com',
  });
  await ctx.bind();
  await ctx.send(owner, '/allow @nobody_here');
  assert.match(ctx.last.text, /未知用户名 @nobody_here/);
  await ctx.relay.handle(ctx.message(a, 'hello', null,
    { from: { id: a, first_name: 'guest', username: 'Guest_Name' } }));
  await ctx.send(owner, '/allow @guest_name');
  assert.match(ctx.last.text, /已加入白名单：@guest_name（202）/);
  await ctx.send(a, 'direct');
  assert.equal(ctx.last.method, 'copyMessage');
  // Rename: the mapping follows the guest's next message.
  await ctx.relay.handle(ctx.message(a, 'renamed', null,
    { from: { id: a, first_name: 'guest', username: 'new_name' } }));
  await ctx.send(owner, '/guest @guest_name');
  assert.match(ctx.last.text, /未知用户名 @guest_name/);
  await ctx.send(owner, '/guest @new_name');
  assert.match(ctx.last.text, /访客 @new_name（202）/);
  assert.match(ctx.last.text, /白名单：是/);
  await ctx.send(owner, '/block @new_name');
  assert.match(ctx.last.text, /已屏蔽访客 @new_name（202）/);
  await ctx.send(owner, '/unblock @new_name');
  assert.match(ctx.last.text, /已解除屏蔽：@new_name（202）/);
});

test('owner /resetdb requires confirmation and zeroes all data', async t => {
  const ctx = mock(t);
  await ctx.bind();
  await ctx.send(a, 'hello');
  await ctx.send(owner, '/allow ' + a);
  await ctx.send(owner, '/block ' + b);
  await ctx.send(owner, '/verify_ttl 30');
  await ctx.send(owner, '/resetdb');
  assert.match(ctx.last.text, /警告/);
  await ctx.send(owner, '/allowlist');
  assert.match(ctx.last.text, /白名单（1 人）/);
  await ctx.send(owner, '/resetdb confirm');
  assert.match(ctx.last.text, /全数据库清理完成/);
  assert.match(ctx.last.text, /聊天消息已删除/);
  const deletions = ctx.calls.filter(call => call.method === 'deleteMessages');
  assert.ok(deletions.some(call => call.chat_id === owner));
  assert.ok(deletions.some(call => call.chat_id === a));
  assert.ok(deletions.every(call => call.message_ids.length <= 100));
  assert.match(ctx.last.text, /访客 1/);
  assert.match(ctx.last.text, /白名单 1/);
  assert.match(ctx.last.text, /黑名单 1/);
  await ctx.send(owner, '/allowlist');
  assert.match(ctx.last.text, /白名单为空/);
  await ctx.send(owner, '/blocklist');
  assert.match(ctx.last.text, /黑名单为空/);
  await ctx.send(owner, '/verify_ttl');
  assert.match(ctx.last.text, /永久/);
  assert.equal(ctx.relay.status().bound, true);
  await ctx.send(a, 'after reset');
  assert.equal(ctx.last.method, 'copyMessage');
});
