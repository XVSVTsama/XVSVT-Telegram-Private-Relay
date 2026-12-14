#!/usr/bin/env node
// Register or remove the Telegram webhook without putting secrets in argv.
// Set BOT_TOKEN, WEBHOOK_URL and WEBHOOK_SECRET in the environment, then run
// this script. Pass --delete (with BOT_TOKEN set) to remove the webhook.
import { createRequire } from 'node:module';
const { validToken } = createRequire(import.meta.url)('../src/telegram.cjs');
const token = (process.env.BOT_TOKEN || '').trim();
const secret = (process.env.WEBHOOK_SECRET || '').trim();
const url = (process.env.WEBHOOK_URL || '').trim();
const remove = process.argv.includes('--delete');

if (!validToken(token)) {
  console.error('BOT_TOKEN is missing or malformed.');
  process.exit(2);
}
if (!remove && (!url.startsWith('https://') || !/^[A-Za-z0-9_-]{16,256}$/.test(secret))) {
  console.error('WEBHOOK_URL must be HTTPS and WEBHOOK_SECRET must be 16-256 URL-safe characters.');
  process.exit(2);
}

const method = remove ? 'deleteWebhook' : 'setWebhook';
const body = remove
  ? { drop_pending_updates: false }
  : {
      url,
      secret_token: secret,
      allowed_updates: ['message'],
      // One connection preserves update order for the shared reply keyboard.
      max_connections: 1,
      drop_pending_updates: false,
    };

const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
  method: 'POST',
  redirect: 'manual',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const result = await response.json().catch(() => null);
if (!result?.ok) {
  console.error(`${method} failed with Telegram error ${result?.error_code || response.status}.`);
  process.exit(1);
}
console.log(remove ? 'Webhook removed; long polling can start again.' : 'Webhook registered.');
