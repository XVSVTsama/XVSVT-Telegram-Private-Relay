<p align="center"><strong>Lightweight · Self-hosted · Auditable · AGPL-3.0-only</strong></p>

<h1 align="center">XVSVT Telegram Private Relay</h1>

<p align="center">Receive Telegram private messages through a bot, then manage visitors in an owner Web App or with a reply keyboard.</p>

<p align="center"><a href="README.md">简体中文</a> · <a href="LICENSE">License</a> · <a href=".github/workflows/ci.yml">CI</a></p>

A dependency-free relay that runs on your Linux host or on Cloudflare Workers. Visitors chat with your bot. On Workers the operator reads and replies in an owner-only Web App pseudo-chat (custom groups, unread badges, synchronized deletion, export, full administration), while the admin chat keeps one auto-refreshing unread summary; on Node messages appear in the operator's private chat with a Reply Keyboard. SQLite or Cloudflare D1 stores recorded message text/captions and media file_id references for history, not media bytes.

## Features

- Relay common Telegram message types between visitors and the operator.
- Workers: owner Web App with custom groups, unread badges, sending every relayable type, synchronized deletion, three-level export re-sent as chat messages, and all owner administration; bot commands keep working.
- Node: Reply Keyboard with up to eight active, unblocked visitors from the last 30 days; select a visitor and send text or media directly, quoting their latest message.
- Preserve native reply context where Telegram provides a matching message ID.
- Manage allowlist/blocklist, verification TTL, and full-database reset by command (ID or @username) or in the Web App; on Node, /block and /unblock also work as quoted replies.
- On Node, bind the first admin with a one-time invite that expires in 60 minutes. On Workers, configure the admin ID directly; an unconfigured owner fails closed.
- Poll Telegram with one locked Node instance, or receive a secret-checked webhook on Workers with processed-update deduplication.
- Run without third-party npm dependencies. Persist state in local SQLite or Cloudflare D1.

An explicit admin reply only uses its quoted message route. An expired or unknown quote is rejected even when another visitor is selected; remove the quote to use the selected visitor, or quote a valid message. Stale, blocked, or malformed visitor-selection controls are consumed and never forwarded as chat text.

The official Telegram Bot API [copyMessage method](https://core.telegram.org/bots/api#copymessage) supports reply markup and reply parameters.

## Layout

~~~text
.github/workflows/ci.yml     Node 22 / 24 tests and source audit
CONTRIBUTING.md              contributor and test rules
Dockerfile, compose.yaml     optional digest-pinned container
LICENSE                      full GNU AGPL-3.0-only text
README.md, README_EN.md      setup and behavior
SECURITY.md                  vulnerability and credential policy
migrations/                 D1 schema and migrations for the Workers runtime
scripts/audit-source.cjs     token and runtime-data scan
scripts/set-webhook.mjs      register or remove the Telegram webhook
src/core.cjs                 routing core shared by both runtimes
src/storage-node.cjs         SQLite storage for Node
src/storage-d1.cjs           D1 storage for Workers
src/relay.cjs                Node entry point and invite/status commands
src/service.cjs               poller, identity checks, process lifecycle
src/worker.mjs               Workers webhook and scheduled cleanup
src/telegram.cjs              small Telegram Bot API client
wrangler.jsonc               Workers and D1 binding configuration
test/relay.test.cjs           offline routing tests
test/worker.test.cjs         offline Workers webhook and D1 tests
test/audit.test.cjs           private-key history audit test
.env.example                 empty configuration template
var/                          local credential and runtime state, ignored
~~~

## Requirements

- Linux, Node.js 22.13.0 or newer. Node 24.22.1 is pinned in .node-version.
- util-linux provides flock.
- A Telegram bot created with [@BotFather](https://t.me/BotFather).

## Install and configure

~~~sh
git clone https://github.com/XVSVTsama/XVSVT-Telegram-Private-Relay.git
cd XVSVT-Telegram-Private-Relay
cp .env.example .env
chmod 600 .env
~~~

Set your own values in .env. Never post a real BotFather token in a chat, issue, pull request, screenshot, or commit.

~~~dotenv
BOT_TOKEN=<token issued by BotFather>
BOT_USERNAME=your_bot_username_without_at
~~~

Run the reproducible, dependency-free install and checks, then start the service.

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run audit
npm start
~~~

Create a private admin invite, then open it only from the Telegram account that will own the bot.

~~~sh
npm run invite
~~~

The link expires after 60 minutes and is consumed once. Other visitors can contact the bot after the admin is bound. Run npm run status to inspect the local service state and npm run stop to stop it.

## Docker Compose

The image pins the multi-platform Node.js 24.22.1 Bookworm slim manifest by digest. Build downloads util-linux from Debian's package service; the image installs no npm dependencies at runtime. Compose sets `RELAY_DATA_DIR=/app/var`, matching the mounted persistent directory and instance lock path.

~~~sh
cp .env.example .env
chmod 600 .env
install -d -m 700 var
RELAY_UID="$(id -u)" RELAY_GID="$(id -g)" docker compose up -d --build
docker compose exec relay node src/service.cjs status
docker compose exec relay node src/service.cjs invite
~~~

The container runs as the mapped host UID/GID and persists its private state in var/. Use docker compose down to stop it; the runtime directory remains on the host.

## Cloudflare Workers deployment

The Workers runtime needs no always-on process: Telegram pushes updates to a webhook, state lives in D1, and a daily Cron Trigger removes routing, guest, and processed-update records older than 30 days. The admin is configured directly instead of bound by invite. New guests must pass Cloudflare Turnstile verification first (`CAPTCHA_MODE=turnstile`); the Node runtime defaults to an arithmetic challenge (`CAPTCHA_MODE=local`). Either can be set to `off`.

1. Run `npx --yes wrangler@4 login`, then `npx --yes wrangler@4 d1 create xvsvt-telegram-private-relay`.
2. Put the printed database ID in `wrangler.jsonc`, and set `BOT_USERNAME` and `OWNER_ID` to your bot username and numeric Telegram ID. Create a Turnstile widget for the Worker's custom domain and set `TURNSTILE_SITE_KEY` and `TURNSTILE_HOSTNAME`. None of these are secrets.
3. Set `BOT_TOKEN`, `WEBHOOK_SECRET`, and `TURNSTILE_SECRET` with `npx --yes wrangler@4 secret put`. Generate the webhook secret yourself (at least 16 random URL-safe characters) and keep it only in Cloudflare and your password manager.
4. Run `npm run cf:d1:migrate`, then `npm run cf:deploy`.
5. Set `BOT_TOKEN`, `WEBHOOK_SECRET`, and `WEBHOOK_URL` (pointing at `https://<your-worker>/telegram/webhook`) in your shell environment, then run `npm run cf:webhook`. Registration uses one connection, `message` updates only, and a secret header that the Worker verifies on every push.

One bot cannot use long polling and a webhook at the same time. Stop the Node runtime before switching to Workers; to switch back, run `scripts/set-webhook.mjs --delete` first, then start polling. The Worker's `/health` path should return `ok`. The Workers free tier is ample for a personal contact relay, but usage beyond the free request or D1 row allowances will be limited.

## Privacy and data retention

On Workers, visitor messages are recorded in D1 for the Web App; on Node they are copied to the admin's Telegram chat. SQLite / D1 stores recorded message text/captions and media file_id references (not media bytes), plus:

- Telegram IDs, display names, usernames, last activity, and the latest visitor-side message ID. Unblocked guest records expire after 30 days without activity.
- Message-ID mappings between the admin and visitor chats, retained for 30 days.
- Blocked Telegram IDs, until explicitly unblocked.
- Admin ID and selected contact, plus the Node runtime's polling offset, invite hash, and local process status, or the Workers runtime's processed update IDs.

Telegram retains the actual visitor and admin conversations. The Node SQLite file is not encrypted, so protect the environment file, var/, and backups with filesystem permissions; on Workers, routing metadata lives in your Cloudflare D1 and the bot token and webhook secret live in Workers Secrets. A BotFather token can control the entire bot.

If a token has appeared in a public post, chat, issue, or repository, revoke it in BotFather and issue a new one. Deleting a Git commit does not revoke a token.

## Testing and audit

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run audit
~~~

The 45 tests cover routing with a mock Bot API and temporary SQLite databases, Workers webhook and D1 behaviour over a temporary SQLite database, plus source auditing with temporary Git repositories. They never contact Telegram, send messages, or read deployment environment variables. The source audit scans the current working tree, exact Git index blobs, and blobs reachable from local Git refs. It detects common Bot/GitHub token patterns, private-key PEM headers, and private runtime paths. Git-ignored local `.env` files that are not forcibly staged are not read; a staged private path is rejected. Run the audit before the first public commit; later runs also inspect committed history. GitHub Actions runs syntax checks, all 45 offline tests, and the source audit on Node.js 22 and 24 with read-only repository permissions. It also builds the container and checks state and invite persistence with networking disabled, a read-only root filesystem, and a writable private volume.

## Operational boundaries

- Only private-chat updates are routed.
- Bots blocked by a recipient, inaccessible accounts, and Telegram message types that cannot be copied may fail.
- An existing Webhook stops startup. The service does not silently remove it.
- Credentials and message content are not written to logs. An ambiguous network result is reported and never automatically resent.
- SQLite commits routing state and update offsets together. On Workers the processed update ID is claimed in D1 before delivery and released only if delivery fails, so Telegram retries cannot duplicate a delivered message; routing and guest state then commit in one batch. Telegram's API and either database cannot share a transaction.

See [architecture](docs/ARCHITECTURE.md), [security policy](SECURITY.md), [contributing](CONTRIBUTING.md), and [changelog](CHANGELOG.md).
