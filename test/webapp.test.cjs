'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { handleWebApp, validateInitData } = require('../src/webapp.cjs');
const { openD1Store } = require('../src/storage-d1.cjs');

const owner = 10123456789;
const guest = 202;
const botToken = '123456789:AAEtesttesttesttesttesttesttest12';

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

function initData(userId, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: 'test-query',
    user: JSON.stringify({ id: userId, first_name: 'owner' }),
  });
  const check = [...params.entries()].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([key, value]) => key + '=' + value).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

async function setup(t) {
  const db = fakeD1();
  t.after(() => db.raw.close());
  const store = openD1Store(db);
  const calls = [];
  let outgoing = 5000;
  const call = async (method, body) => {
    calls.push({ method, ...body });
    return { message_id: ++outgoing };
  };
  const request = (route, body, userId = owner) => handleWebApp(new Request(
    'https://relay.example.com/app/api/' + route, {
      method: body ? 'POST' : 'GET',
      headers: {
        'x-init-data': initData(userId),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }), { store, call, botToken, ownerId: owner });
  await store.saveGuest(guest, '访客甲', 'guest_a', Date.now());
  const incoming = await store.recordMessage({
    guest, direction: 'in', type: 'text', text: '你好',
    guestMessageId: 11, ownerMessageId: 21, created: Date.now(),
  });
  return { db, store, calls, request, incoming };
}

test('initData validation accepts the owner and rejects tampering', async () => {
  assert.equal((await validateInitData(initData(owner), botToken)).id, owner);
  const tampered = initData(owner).replace('owner', 'hacker');
  assert.equal(await validateInitData(tampered, botToken), null);
  assert.equal(await validateInitData(initData(owner, 1000), botToken), null);
});

test('web app api requires the owner', async t => {
  const ctx = await setup(t);
  assert.equal((await ctx.request('state', null, guest)).status, 401);
  const state = await (await ctx.request('state')).json();
  assert.equal(state.guests.length, 1);
  assert.equal(state.guests[0].unread, 1);
  assert.equal(state.guests[0].last_text, '你好');
});

test('web app sends, groups, exports, deletes and administers', async t => {
  const ctx = await setup(t);
  const sent = await (await ctx.request('send',
    { guest, type: 'text', text: '回复你' })).json();
  assert.equal(sent.message.direction, 'out');
  assert.equal(ctx.calls.at(-1).method, 'sendMessage');
  assert.equal(ctx.calls.at(-1).chat_id, guest);

  const group = await (await ctx.request('groups',
    { action: 'create', name: '重要', icon: '⭐' })).json();
  await ctx.request('groups',
    { action: 'member', groupId: group.id, guest, member: true });
  const state = await (await ctx.request('state')).json();
  assert.equal(state.groups[0].name, '重要');
  assert.deepEqual(state.members, [{ group_id: group.id, guest }]);

  const exported = await (await ctx.request('export',
    { groupIds: [group.id] })).json();
  assert.equal(exported.exported, 2);
  assert.equal(ctx.calls.filter(call => call.method === 'copyMessage').length, 2);

  await ctx.request('admin', { action: 'allow', guest });
  await ctx.request('admin', { action: 'ttl', days: 30 });
  const after = await (await ctx.request('state')).json();
  assert.equal(after.guests[0].allowed, 1);
  assert.equal(after.verifyTtlDays, 30);

  const deleted = await (await ctx.request('delete',
    { ids: [ctx.incoming] })).json();
  assert.equal(deleted.deleted, 1);
  const deletions = ctx.calls.filter(call => call.method === 'deleteMessage');
  assert.deepEqual(deletions.map(call => [call.chat_id, call.message_id]),
    [[guest, 11], [owner, 21]]);
  const messages = await (await ctx.request('messages?guest=' + guest)).json();
  assert.equal(messages.messages.length, 1);
  assert.equal(messages.messages[0].text, '回复你');
});

test('summary notification refreshes and deletes when all read', async t => {
  const { refreshNotification } = require('../src/webapp.cjs');
  const ctx = await setup(t);
  const deps = {
    store: ctx.store,
    call: async (method, body) => {
      ctx.calls.push({ method, ...body });
      return { message_id: 777 };
    },
    ownerId: owner, webAppUrl: 'https://relay.example.com/app',
  };
  await refreshNotification(deps);
  assert.equal(ctx.calls.at(-1).method, 'sendMessage');
  assert.match(ctx.calls.at(-1).text, /1 条未读/);
  await ctx.request('read', { guest, upToId: ctx.incoming });
  const deletions = ctx.calls.filter(call => call.method === 'deleteMessage');
  assert.equal(deletions.length, 1);
  assert.equal(deletions[0].message_id, 777);
  assert.equal(await ctx.store.getNotificationId(), null);
});
