import core from './core.cjs';
import d1Store from './storage-d1.cjs';
import telegram from './telegram.cjs';

const { createRelay, TTL } = core;
const { openD1Store } = d1Store;
const { makeApi, validToken } = telegram;

const validSecret = secret => /^[A-Za-z0-9_-]{16,256}$/.test(secret || '');

function sameSecret(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function configuration(env) {
  const ownerId = Number(env.OWNER_ID);
  if (!validToken(env.BOT_TOKEN) || !validSecret(env.WEBHOOK_SECRET) ||
      !Number.isSafeInteger(ownerId) || ownerId <= 0 || !env.DB) {
    throw new Error('CONFIG');
  }
  return { ownerId, botUsername: env.BOT_USERNAME || '' };
}

export function makeWorker({ makeCall = token => makeApi(token) } = {}) {
  // Reuse one relay per isolate while the bindings it was built from stay
  // the same. Recreating it per request also reset the hourly cleanup gate,
  // so retention cleanup ran on every webhook.
  let cached = null;
  function relayFor(env) {
    const key = [env.DB, env.BOT_TOKEN, env.OWNER_ID, env.BOT_USERNAME];
    if (cached && cached.key.every((value, index) => value === key[index])) return cached.relay;
    const { ownerId, botUsername } = configuration(env);
    const relay = createRelay({
      store: openD1Store(env.DB),
      call: makeCall(env.BOT_TOKEN),
      botUsername,
      ownerId,
    });
    cached = { key, relay };
    return relay;
  }

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/health') {
        return new Response('ok\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (request.method !== 'POST' || url.pathname !== '/telegram/webhook') {
        return new Response('not found\n', { status: 404 });
      }
      if (!validSecret(env.WEBHOOK_SECRET) ||
          !sameSecret(request.headers.get('x-telegram-bot-api-secret-token'), env.WEBHOOK_SECRET)) {
        return new Response('unauthorized\n', { status: 401 });
      }
      let relay;
      try {
        relay = relayFor(env);
      } catch (error) {
        console.error('relay failed', error?.message || 'LOCAL_ERROR');
        return new Response('error\n', { status: 500 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response('bad request\n', { status: 400 });
      }
      try {
        await relay.handle(update);
        return new Response('ok\n');
      } catch (error) {
        // Only a coarse code is logged: never the token, update, or message.
        console.error('relay failed', Number.isInteger(error?.code) ? error.code : error?.message || 'LOCAL_ERROR');
        return new Response('error\n', { status: 500 });
      }
    },

    async scheduled(_controller, env) {
      // Retention cleanup needs only the database; a broken bot token or
      // owner setting must not stop expired data from being deleted.
      if (!env.DB) throw new Error('CONFIG');
      await openD1Store(env.DB).cleanup(Date.now() - TTL);
    },
  };
}

export default makeWorker();
