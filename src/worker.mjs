import core from './core.cjs';
import d1Store from './storage-d1.cjs';
import telegram from './telegram.cjs';
import turnstile from './turnstile.cjs';
import webapp from './webapp.cjs';

const { createRelay, TTL, guestVerified } = core;
const { openD1Store } = d1Store;
const { makeApi, validToken } = telegram;
const { CHALLENGE_TOKEN_RE, createVerificationPage, hashChallengeToken, verifyTurnstileToken } = turnstile;
const { handleWebApp } = webapp;

const validSecret = secret => /^[A-Za-z0-9_-]{16,256}$/.test(secret || '');
const validHostname = hostname => typeof hostname === 'string' && hostname.length <= 253 &&
  hostname === hostname.toLowerCase() &&
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(hostname);
const validSitekey = sitekey => typeof sitekey === 'string' && /^[A-Za-z0-9_-]{10,128}$/.test(sitekey);

function sameSecret(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function configuration(env) {
  const ownerId = Number(env.OWNER_ID);
  const captchaMode = env.CAPTCHA_MODE ?? 'turnstile';
  if (captchaMode !== 'turnstile' && captchaMode !== 'off') throw new Error('CAPTCHA_MODE');
  if (!validToken(env.BOT_TOKEN) || !validSecret(env.WEBHOOK_SECRET) ||
      !Number.isSafeInteger(ownerId) || ownerId <= 0 || !env.DB) {
    throw new Error('CONFIG');
  }
  if (captchaMode === 'turnstile' &&
      (!validSitekey(env.TURNSTILE_SITE_KEY) || !validSecret(env.TURNSTILE_SECRET) ||
       !validHostname(env.TURNSTILE_HOSTNAME))) {
    throw new Error('TURNSTILE_CONFIG');
  }
  return { ownerId, botUsername: env.BOT_USERNAME || '', captchaMode };
}

function jsonResponse(payload, status = 200) {
  return Response.json(payload, {
    status,
    headers: { 'cache-control': 'no-store, max-age=0', 'x-content-type-options': 'nosniff' },
  });
}

function pageConfig(env, request) {
  const expectedHostname = env.TURNSTILE_HOSTNAME;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (!validHostname(expectedHostname) || url.protocol !== 'https:' ||
      url.host !== expectedHostname || !validSitekey(env.TURNSTILE_SITE_KEY) ||
      !validSecret(env.TURNSTILE_SECRET) || !env.DB) return null;
  return { expectedHostname };
}

function sameOriginPost(request, expectedHostname) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.host === expectedHostname &&
    request.headers.get('origin') === `https://${expectedHostname}` &&
    request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

async function readJson(request) {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > 4096) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 4096) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function makeWorker({
  makeCall = token => makeApi(token),
  logger = console,
  now = Date.now,
  verifyTurnstile = options => verifyTurnstileToken(options),
} = {}) {
  // Reuse one relay per isolate while the bindings it was built from stay
  // the same. Recreating it per request also reset the hourly cleanup gate,
  // so retention cleanup ran on every webhook.
  let cached = null;
  function relayFor(env) {
    const key = [env.DB, env.BOT_TOKEN, env.OWNER_ID, env.BOT_USERNAME, env.CAPTCHA_MODE,
      env.TURNSTILE_HOSTNAME, env.TURNSTILE_SITE_KEY, env.TURNSTILE_SECRET];
    if (cached && cached.key.every((value, index) => value === key[index])) return cached.relay;
    const { ownerId, botUsername, captchaMode } = configuration(env);
    const relay = createRelay({
      store: openD1Store(env.DB),
      call: makeCall(env.BOT_TOKEN),
      botUsername,
      ownerId,
      captchaMode,
      verificationUrl: captchaMode === 'turnstile' ? `https://${env.TURNSTILE_HOSTNAME}` : '',
      webAppUrl: validHostname(env.TURNSTILE_HOSTNAME)
        ? `https://${env.TURNSTILE_HOSTNAME}/app` : '',
      now,
      log: (...entries) => logger.info(...entries),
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
      if (url.pathname === '/app' || url.pathname.startsWith('/app/api/')) {
        const ownerId = Number(env.OWNER_ID);
        if (!validToken(env.BOT_TOKEN) || !Number.isSafeInteger(ownerId) || !env.DB) {
          return jsonResponse({ ok: false }, 503);
        }
        return handleWebApp(request, {
          store: openD1Store(env.DB),
          call: makeCall(env.BOT_TOKEN),
          botToken: env.BOT_TOKEN,
          ownerId,
          webAppUrl: validHostname(env.TURNSTILE_HOSTNAME)
            ? `https://${env.TURNSTILE_HOSTNAME}/app` : '',
          now,
        });
      }
      if (url.pathname === '/verify') {
        if (request.method !== 'GET') return new Response('method not allowed\n', { status: 405 });
        if (!pageConfig(env, request)) return new Response('verification unavailable\n', { status: 503 });
        return createVerificationPage(env.TURNSTILE_SITE_KEY);
      }
      if (url.pathname === '/verify/challenge' || url.pathname === '/verify/complete') {
        const config = pageConfig(env, request);
        if (request.method !== 'POST' || !config || !sameOriginPost(request, config.expectedHostname)) {
          return jsonResponse({ ok: false }, 403);
        }
        const body = await readJson(request);
        if (!body || typeof body.challenge !== 'string' || !CHALLENGE_TOKEN_RE.test(body.challenge)) {
          return jsonResponse({ ok: false }, 400);
        }
        let challengeHash;
        try {
          challengeHash = await hashChallengeToken(body.challenge);
        } catch {
          return jsonResponse({ ok: false }, 400);
        }
        const store = openD1Store(env.DB);
        let challenge;
        try {
          challenge = await store.getTurnstileChallengeByHash(challengeHash, now());
        } catch {
          return jsonResponse({ ok: false }, 503);
        }
        if (!challenge) {
          return jsonResponse(
            { ok: false, message: '验证链接已失效，请返回 Telegram 重新发起。' }, 410);
        }
        if (url.pathname === '/verify/challenge') {
          if (challenge.verifiedAt) return jsonResponse({ ok: false }, 410);
          return jsonResponse({ sitekey: env.TURNSTILE_SITE_KEY, cdata: challengeHash });
        }
        if (challenge.verifiedAt) {
          return jsonResponse(
            { ok: false, message: '验证链接已失效，请返回 Telegram 重新发起。' }, 410);
        }
        const token = body.token;
        if (typeof token !== 'string' || token.length < 1 || token.length > 2048) {
          return jsonResponse({ ok: false, message: '验证失败，请重试。' }, 400);
        }
        let valid = false;
        try {
          valid = await verifyTurnstile({
            token,
            secret: env.TURNSTILE_SECRET,
            expectedHostname: config.expectedHostname,
            expectedCdata: challengeHash,
            log: (...entries) => logger.warn?.(...entries),
          });
        } catch {
          return jsonResponse({ ok: false, message: '验证服务暂时不可用，请稍后重试。' }, 503);
        }
        if (!valid) {
          return jsonResponse({ ok: false, message: '验证失败或令牌已过期，请重试。' }, 400);
        }
        let completed;
        try {
          completed = await store.completeTurnstileChallenge(challengeHash, now());
        } catch {
          return jsonResponse({ ok: false, message: '暂时无法保存，请返回 Telegram 重新发起。' }, 503);
        }
        if (!completed) {
          return jsonResponse(
            { ok: false, message: '验证链接已失效，请返回 Telegram 重新发起。' }, 410);
        }
        const call = makeCall(env.BOT_TOKEN);
        await call('sendMessage', { chat_id: challenge.guest, text: guestVerified })
          .catch(() => {});
        if (Number.isSafeInteger(challenge.promptMessageId)) {
          await call('deleteMessage', {
            chat_id: challenge.guest, message_id: challenge.promptMessageId,
          }).catch(() => {});
        }
        return jsonResponse({ ok: true });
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
        logger.error?.('relay failed', Number.isInteger(error?.code) ? error.code : 'LOCAL_ERROR');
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
        logger.error?.('relay failed', Number.isInteger(error?.code) ? error.code : 'LOCAL_ERROR');
        return new Response('error\n', { status: 500 });
      }
    },

    async scheduled(_controller, env) {
      // Retention cleanup needs only the database; a broken bot token or
      // owner setting must not stop expired data from being deleted.
      if (!env.DB) throw new Error('CONFIG');
      const at = now();
      await openD1Store(env.DB).cleanup(at - TTL, at);
    },
  };
}

export default makeWorker();
