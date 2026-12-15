'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const owner = 10123456789;
const guest = 202;
const secret = 'test-webhook-secret-0123456789';

// Minimal D1-shaped adapter over node:sqlite so tests execute the real
// migration and the real SQL in storage-d1.cjs, without network or Wrangler.
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const migrations = path.join(__dirname, '..', 'migrations');
  for (const file of fs.readdirSync(migrations).sort()) {
    db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
  }
  const statement = query => {
    let params = [];
    const prepared = {
      bind(...values) { params = values; return prepared; },
      async first() { return db.prepare(query).get(...params) || null; },
      async all() { return { results: db.prepare(query).all(...params) }; },
      async run() {
        const result = db.prepare(query).run(...params);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
      execute() {
        if (/^\s*SELECT/i.test(query)) {
          return { success: true, results: db.prepare(query).all(...params), meta: { changes: 0 } };
        }
        const result = db.prepare(query).run(...params);
        return { success: true, results: [], meta: { changes: Number(result.changes) } };
      },
    };
    return prepared;
  };
  return {
    raw: db,
    prepare: statement,
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(item => item.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

async function setup(t, respond, workerOptions = {}, envOverrides = {}) {
  const { makeWorker } = await import('../src/worker.mjs');
  const calls = [];
  let outgoing = 900;
  const worker = makeWorker({
    ...workerOptions,
    makeCall: () => async (method, body) => {
      calls.push({ method, ...body });
      if (respond) return respond(method, body, calls.length);
      return { message_id: ++outgoing };
    },
  });
  const env = {
    DB: fakeD1(),
    BOT_TOKEN: '123456789:' + 'A'.repeat(35),
    BOT_USERNAME: 'examplebot',
    OWNER_ID: String(owner),
    WEBHOOK_SECRET: secret,
    CAPTCHA_MODE: 'off',
    ...envOverrides,
  };
  t.after(() => env.DB.raw.close());
  const post = (update, headers = {}) => worker.fetch(new Request('https://relay.example/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret, ...headers },
    body: JSON.stringify(update),
  }), env);
  let updateId = 1;
  const message = (id, text, reply) => {
    const m = {
      message_id: updateId + 10,
      chat: { type: 'private', id },
      from: { id, first_name: 'guest' },
      text,
    };
    if (reply) m.reply_to_message = { message_id: reply };
    return { update_id: updateId++, message: m };
  };
  return { worker, env, calls, post, message, get lastId() { return outgoing; } };
}

test('worker rejects a wrong webhook secret without calling Telegram', async t => {
  const ctx = await setup(t);
  const response = await ctx.post(ctx.message(guest, 'hi'), {
    'x-telegram-bot-api-secret-token': 'wrong-webhook-secret-012345',
  });
  assert.equal(response.status, 401);
  assert.equal(ctx.calls.length, 0);
});

test('worker relays guest and owner messages and ignores duplicate updates', async t => {
  const ctx = await setup(t);
  const inbound = ctx.message(guest, 'hello');
  assert.equal((await ctx.post(inbound)).status, 200);
  assert.equal(ctx.calls.at(-1).method, 'copyMessage');
  assert.equal(ctx.calls.at(-1).chat_id, owner);
  assert.match(ctx.calls.at(-1).reply_markup.keyboard[0][0].text, /202/);
  const card = ctx.lastId;

  // Telegram may retry a webhook whose response was lost.
  assert.equal((await ctx.post(inbound)).status, 200);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 1);

  assert.equal((await ctx.post(ctx.message(owner, 'answer', card))).status, 200);
  assert.equal(ctx.calls.at(-1).chat_id, guest);
  assert.equal(ctx.calls.at(-1).reply_parameters.message_id, inbound.message.message_id);
});

test('worker fails closed when the owner is not configured', async t => {
  const ctx = await setup(t);
  ctx.env.OWNER_ID = '0';
  const response = await ctx.post(ctx.message(guest, 'hi'));
  assert.equal(response.status, 500);
  assert.equal(ctx.calls.length, 0);
});

test('scheduled cleanup expires links, guests, and processed updates', async t => {
  const ctx = await setup(t);
  await ctx.post(ctx.message(guest, 'hello'));
  const old = Date.now() - 31 * 86400000;
  ctx.env.DB.raw.prepare('UPDATE links SET created=?').run(old);
  ctx.env.DB.raw.prepare('UPDATE guests SET last_seen=?').run(old);
  ctx.env.DB.raw.prepare('UPDATE processed_updates SET created=?').run(old);
  await ctx.worker.scheduled({}, ctx.env);
  for (const table of ['links', 'guests', 'processed_updates']) {
    assert.equal(ctx.env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
});

test('health endpoint does not expose configuration', async t => {
  const ctx = await setup(t);
  const response = await ctx.worker.fetch(new Request('https://relay.example/health'), ctx.env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok\n');
});

test('concurrent duplicate webhooks deliver only once', async t => {
  const ctx = await setup(t);
  const inbound = ctx.message(guest, 'hello');
  const responses = await Promise.all([ctx.post(inbound), ctx.post(inbound)]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 1);
});

test('a failed delivery releases the claim so the retry can deliver', async t => {
  let attempts = 0;
  const ctx = await setup(t, () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('TELEGRAM_401'), { code: 401 });
    return { message_id: 901 };
  });
  const inbound = ctx.message(guest, 'hello');
  assert.equal((await ctx.post(inbound)).status, 500);
  assert.equal((await ctx.post(inbound)).status, 200);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 2);
  assert.equal(ctx.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM processed_updates').get().n, 1);
});

test('scheduled cleanup runs even when bot configuration is broken', async t => {
  const ctx = await setup(t);
  await ctx.post(ctx.message(guest, 'hello'));
  const old = Date.now() - 31 * 86400000;
  ctx.env.DB.raw.prepare('UPDATE guests SET last_seen=?').run(old);
  delete ctx.env.BOT_TOKEN;
  ctx.env.OWNER_ID = '0';
  await ctx.worker.scheduled({}, ctx.env);
  assert.equal(ctx.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM guests').get().n, 0);
});

test('blocked guests are not written back on each message', async t => {
  const ctx = await setup(t);
  await ctx.post(ctx.message(guest, 'hello'));
  const card = ctx.lastId;
  await ctx.post(ctx.message(owner, '/block', card));
  const seen = ctx.env.DB.raw.prepare('SELECT last_seen FROM guests WHERE id=?').get(guest).last_seen;
  await new Promise(resolve => setTimeout(resolve, 5));
  const callsBefore = ctx.calls.length;
  assert.equal((await ctx.post(ctx.message(guest, 'still here'))).status, 200);
  assert.equal(ctx.calls.length, callsBefore);
  assert.equal(
    ctx.env.DB.raw.prepare('SELECT last_seen FROM guests WHERE id=?').get(guest).last_seen, seen);
});

test('turnstile verification gates new guests until completed in the browser', async t => {
  const verified = [];
  const ctx = await setup(t, null, {
    verifyTurnstile: async options => { verified.push(options); return true; },
  }, {
    CAPTCHA_MODE: 'turnstile',
    TURNSTILE_SITE_KEY: 'test-site-key-0123456789',
    TURNSTILE_SECRET: 'test-turnstile-secret-0123456789',
    TURNSTILE_HOSTNAME: 'relay.example.com',
  });
  await ctx.post(ctx.message(guest, 'hello'));
  assert.equal(ctx.lastId, 901);
  const prompt = ctx.calls.at(-1);
  assert.equal(prompt.method, 'sendMessage');
  const url = prompt.reply_markup.inline_keyboard[0][0].url;
  const token = url.split('#')[1];
  assert.match(url, /^https:\/\/relay\.example\.com\/verify#/);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 0);

  const page = await ctx.worker.fetch(new Request('https://relay.example.com/verify'), ctx.env);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Cloudflare 人机验证/);

  const post = (path, body, origin = 'https://relay.example.com') =>
    ctx.worker.fetch(new Request('https://relay.example.com' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify(body),
    }), ctx.env);
  assert.equal((await post('/verify/challenge', { challenge: token }, 'https://evil.example')).status, 403);
  const challenge = await post('/verify/challenge', { challenge: token });
  assert.equal(challenge.status, 200);
  const { sitekey, cdata } = await challenge.json();
  assert.equal(sitekey, 'test-site-key-0123456789');
  assert.match(cdata, /^[0-9a-f]{64}$/);

  const complete = await post('/verify/complete', { challenge: token, token: 'turnstile-token' });
  assert.equal(complete.status, 200);
  assert.deepEqual(await complete.json(), { ok: true });
  assert.equal(verified[0].expectedHostname, 'relay.example.com');
  assert.equal(verified[0].expectedCdata, cdata);
  const notice = ctx.calls.at(-2);
  assert.equal(notice.method, 'sendMessage');
  assert.equal(notice.chat_id, guest);
  assert.match(notice.text, /^验证成功。/);
  assert.match(notice.text, /请重新发送刚才的内容/);
  assert.deepEqual(ctx.calls.at(-1), { method: 'deleteMessage', chat_id: guest, message_id: 901 });

  await ctx.post(ctx.message(guest, 'hello again'));
  assert.equal(ctx.calls.at(-1).method, 'sendMessage');
  assert.equal(ctx.calls.at(-1).chat_id, owner);
  assert.match(ctx.calls.at(-1).text, /1 条未读访客消息/);
  const row = ctx.env.DB.raw.prepare(
    'SELECT human_verified_at, last_seen FROM guests WHERE id=?').get(guest);
  assert.ok(row.human_verified_at > 0);
  await new Promise(resolve => setTimeout(resolve, 5));
  await ctx.post(ctx.message(guest, 'direct now'));
  assert.equal(ctx.calls.at(-1).method, 'editMessageText');
  assert.match(ctx.calls.at(-1).text, /2 条未读访客消息/);
  assert.ok(ctx.env.DB.raw.prepare('SELECT last_seen FROM guests WHERE id=?')
    .get(guest).last_seen > row.last_seen);
});

test('turnstile verify logs the failure reason without token or secret', async () => {
  const { verifyTurnstileToken } = require('../src/turnstile.cjs');
  const base = {
    token: 'turnstile-token-value',
    secret: 'turnstile-secret-value',
    expectedHostname: 'relay.example.com',
    expectedCdata: 'a'.repeat(64),
  };
  const cases = [
    [{ success: false, 'error-codes': ['invalid-input-secret'] }, 'siteverify_rejected', 'invalid-input-secret'],
    [{ success: true, hostname: 'other.example.com', action: 'guest_verify', cdata: base.expectedCdata }, 'field_mismatch', 'hostname'],
    [{ success: true, hostname: base.expectedHostname, action: 'guest_verify', cdata: 'b'.repeat(64) }, 'field_mismatch', 'cdata'],
  ];
  for (const [result, reason, detail] of cases) {
    const entries = [];
    const valid = await verifyTurnstileToken({
      ...base,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => result }),
      log: (...args) => entries.push(args.join(' ')),
    });
    assert.equal(valid, false);
    assert.equal(entries.length, 1);
    assert.ok(entries[0].includes(reason), entries[0]);
    assert.ok(entries[0].includes(detail), entries[0]);
    assert.ok(!entries[0].includes(base.token));
    assert.ok(!entries[0].includes(base.secret));
    assert.ok(!entries[0].includes(base.expectedCdata));
  }
});

test('turnstile siteverify fetch uses a Workers-supported redirect mode', async () => {
  const { verifyTurnstileToken } = require('../src/turnstile.cjs');
  let seen;
  const valid = await verifyTurnstileToken({
    token: 'turnstile-token-value',
    secret: 'turnstile-secret-value',
    expectedHostname: 'relay.example.com',
    expectedCdata: 'a'.repeat(64),
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, status: 200, json: async () => ({
        success: true, hostname: 'relay.example.com', action: 'guest_verify', cdata: 'a'.repeat(64),
      }) };
    },
  });
  assert.equal(valid, true);
  assert.equal(seen.init.redirect, 'manual');
});

test('verification expires after the owner-set ttl', async t => {
  let current = 1797000000000;
  const ctx = await setup(t, null, {
    now: () => current,
    verifyTurnstile: async () => true,
  }, {
    CAPTCHA_MODE: 'turnstile',
    TURNSTILE_SITE_KEY: 'test-site-key-0123456789',
    TURNSTILE_SECRET: 'test-turnstile-secret-0123456789',
    TURNSTILE_HOSTNAME: 'relay.example.com',
  });
  await ctx.post(ctx.message(guest, 'hello'));
  const token = ctx.calls.at(-1).reply_markup.inline_keyboard[0][0].url.split('#')[1];
  const complete = await ctx.worker.fetch(new Request('https://relay.example.com/verify/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://relay.example.com' },
    body: JSON.stringify({ challenge: token, token: 'turnstile-token' }),
  }), ctx.env);
  assert.equal(complete.status, 200);
  await ctx.post(ctx.message(guest, 'verified'));
  assert.equal(ctx.calls.at(-1).method, 'sendMessage');
  assert.match(ctx.calls.at(-1).text, /未读访客消息/);
  await ctx.post(ctx.message(owner, '/verify_ttl 1'));
  assert.match(ctx.calls.at(-1).text, /已设为 1 天/);
  current += 2 * 24 * 3600000;
  await ctx.post(ctx.message(guest, 'expired'));
  assert.match(ctx.calls.at(-1).text, /人机验证/);
  await ctx.post(ctx.message(owner, '/guest ' + guest));
  assert.match(ctx.calls.at(-1).text, /验证到期：/);
});
