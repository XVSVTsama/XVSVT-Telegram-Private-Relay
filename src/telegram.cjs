'use strict';

class TelegramError extends Error {
  constructor(code, retryAfter = 0) {
    super(code ? 'TELEGRAM_' + code : 'TRANSPORT');
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const validToken = token => /^\d{7,12}:[\w-]{35}$/.test(token || '');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function requestSignal(timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    },
  };
}

function makeApi(token, fetcher = fetch, pause = delay) {
  return async function call(method, body = {}, signal) {
    for (let attempt = 0; ; attempt++) {
      const request = requestSignal(((body.timeout || 0) + 15) * 1000, signal);
      let result, status;
      try {
        const response = await fetcher('https://api.telegram.org/bot' + token + '/' + method, {
          method: 'POST',
          // Workers does not support redirect:'error'; manual never follows a
          // redirect carrying the token-bearing URL to another origin.
          redirect: 'manual',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: request.signal,
        });
        status = response.status;
        if (status >= 300 && status < 400) throw new TelegramError(0);
        result = await response.json();
      } catch (error) {
        // Never propagate a URL, message text, or the underlying exception.
        if (error instanceof TelegramError) throw error;
        throw new TelegramError(0);
      } finally {
        request.done();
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

module.exports = { makeApi, checkBot, TelegramError, validToken };
