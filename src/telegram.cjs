'use strict';
const { setTimeout: delay } = require('node:timers/promises');

class TelegramError extends Error {
  constructor(code, retryAfter = 0) {
    super(code ? 'TELEGRAM_' + code : 'TRANSPORT');
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function makeApi(token, fetcher = fetch, pause = delay) {
  return async function call(method, body = {}, signal) {
    for (let attempt = 0; ; attempt++) {
      const timer = AbortSignal.timeout(((body.timeout || 0) + 15) * 1000);
      let result, status;
      try {
        const response = await fetcher('https://api.telegram.org/bot' + token + '/' + method, {
          method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: signal ? AbortSignal.any([timer, signal]) : timer,
        });
        status = response.status;
        result = await response.json();
      } catch {
        // Never propagate a URL, message text, or the underlying exception.
        throw new TelegramError(0);
      }
      if (result?.ok === true) return result.result;
      const code = Number(result?.error_code) || status || 0;
      const retry = Number(result?.parameters?.retry_after) || 0;
      if (code !== 429 || attempt || retry < 1 || retry > 20 || signal?.aborted) {
        throw new TelegramError(code, retry);
      }
      // Telegram explicitly rejected the request. Only this case is safe to retry.
      await pause(retry * 1000);
    }
  };
}

async function checkBot(call, expectedId, expectedUsername) {
  const me = await call('getMe');
  if (me?.id !== expectedId || !me.is_bot || me.username?.toLowerCase() !== expectedUsername?.replace(/^@/, '').toLowerCase()) {
    throw new Error('IDENTITY');
  }
  const info = await call('getWebhookInfo');
  if (info?.url !== '') throw new Error('WEBHOOK');
}

module.exports = { makeApi, checkBot };
