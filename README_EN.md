<p align="center"><strong>Lightweight · Self-hosted · Auditable · AGPL-3.0-only</strong></p>

<h1 align="center">XVSVT Telegram Private Relay</h1>

<p align="center">Receive Telegram private messages in one admin chat, then switch contacts with a custom reply keyboard.</p>

<p align="center"><a href="README.md">简体中文</a> · <a href="LICENSE">License</a> · <a href=".github/workflows/ci.yml">CI</a></p>

A dependency-free Node.js relay that runs on your Linux host. Visitors chat with your bot. Messages appear in the operator's private chat; the operator can reply to a visitor or select one from the Reply Keyboard and send a new message directly. SQLite stores routing metadata locally, never message bodies or media.

## Features

- Copy common Telegram message types between visitors and one private admin chat.
- Show visitor display name and Telegram ID in the admin's Reply Keyboard. The list contains up to eight active, unblocked visitors from the last 30 days.
- Select a visitor and send text or media directly. Each outbound message replies to that visitor's latest message.
- Preserve native reply context where Telegram provides a matching message ID.
- Block or unblock a visitor by replying to one of their messages with /block or /unblock.
- Bind the first admin with a one-time invite that expires in 60 minutes. It cannot transfer a bound bot to a different admin.
- Poll Telegram with one locked instance, bounded retry delays, and bot identity and webhook checks.
- Run without third-party npm dependencies. Persist state in local SQLite.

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
scripts/audit-source.cjs     token and runtime-data scan
src/relay.cjs                SQLite state and message routing
src/service.cjs               poller, identity checks, process lifecycle
src/telegram.cjs              small Telegram Bot API client
test/relay.test.cjs           offline routing tests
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

## Privacy and data retention

The bot copies visitor messages to the admin's Telegram chat. SQLite does not contain message bodies or media. It stores:

- Telegram IDs, display names, usernames, last activity, and the latest visitor-side message ID. Unblocked guest records expire after 30 days without activity.
- Message-ID mappings between the admin and visitor chats, retained for 30 days.
- Blocked Telegram IDs, until explicitly unblocked.
- Admin ID, selected contact, polling offset, invite hash, and local process status.

Telegram retains the actual visitor and admin conversations. SQLite is not encrypted. Protect the environment file, var/, and backups with filesystem permissions. A BotFather token can control the entire bot.

If a token has appeared in a public post, chat, issue, or repository, revoke it in BotFather and issue a new one. Deleting a Git commit does not revoke a token.

## Testing and audit

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run audit
~~~

The 22 tests cover routing with a mock Bot API and temporary SQLite databases, plus source auditing with temporary Git repositories. They never contact Telegram, send messages, or read deployment environment variables. The source audit scans the current working tree, exact Git index blobs, and blobs reachable from local Git refs. It detects common Bot/GitHub token patterns, private-key PEM headers, and private runtime paths. Git-ignored local `.env` files that are not forcibly staged are not read; a staged private path is rejected. Run the audit before the first public commit; later runs also inspect committed history. GitHub Actions runs syntax checks, all 22 offline tests, and the source audit on Node.js 22 and 24 with read-only repository permissions. It also builds the container and checks state and invite persistence with networking disabled, a read-only root filesystem, and a writable private volume.

## Operational boundaries

- Only private-chat updates are routed.
- Bots blocked by a recipient, inaccessible accounts, and Telegram message types that cannot be copied may fail.
- An existing Webhook stops startup. The service does not silently remove it.
- Credentials and message content are not written to logs. An ambiguous network result is reported and never automatically resent.
- SQLite commits routing state and update offsets together. Telegram's API and the local database cannot share a transaction; a power loss in the brief interval after Telegram accepts a message and before SQLite commits can exceptionally cause that update to replay.

See [architecture](docs/ARCHITECTURE.md), [security policy](SECURITY.md), [contributing](CONTRIBUTING.md), and [changelog](CHANGELOG.md).
