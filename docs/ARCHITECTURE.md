# Architecture and data flow

## Components

- src/core.cjs holds the routing logic shared by both runtimes and depends only on a storage interface and a Telegram API caller.
- src/service.cjs validates configuration and bot identity, checks that no webhook is registered, and starts one long-polling worker protected by util-linux flock. src/storage-node.cjs persists state in local SQLite.
- src/worker.mjs is the Cloudflare Workers entry point. It verifies the webhook secret header, takes the owner ID from configuration, serves the Turnstile verification page and its two same-origin JSON endpoints, and runs retention cleanup from a Cron Trigger. src/storage-d1.cjs persists the same routing state in D1, plus processed update IDs claimed before delivery for webhook-retry deduplication.
- Guest verification is mode-based: `off`, `local` (arithmetic challenge, the Node default, src/captcha.cjs), or `turnstile` (the Workers default, src/turnstile.cjs). Challenge tokens are stored only as SHA-256 hashes; a verified guest is recorded on the guest row.
- src/telegram.cjs is a small built-in-fetch client shared by both runtimes. It posts JSON, limits each request, removes URLs and response bodies from thrown errors, and retries only an explicit Telegram 429 with a bounded retry_after value.
- test/relay.test.cjs and test/worker.test.cjs supply a fake Bot API and temporary databases (the D1 tests execute the real migration and SQL over node:sqlite). Tests never issue HTTP requests.

## Message flow

~~~mermaid
flowchart LR
  V[Visitor private chat] -->|message| T[Telegram Bot API]
  T -->|long poll or webhook| R[Relay core]
  R -->|copyMessage plus admin Reply Keyboard| A[Admin private chat]
  A -->|selected contact or reply| R
  R -->|copyMessage and native reply| T
  T -->|reply to visitor| V
  R <-->|message IDs, contact metadata, offset or processed IDs| DB[(SQLite or D1)]
~~~

Incoming visitor messages are copied to the bound admin. The copy receives a custom Reply Keyboard with recent active visitors. Tapping a keyboard button stores that visitor as the active contact. An unquoted admin message is sent only when the active contact is still known and has a nonexpired last-message ID. The copy quotes that message and updates the last-message ID after Telegram returns success. Quoting a visitor message always selects that message's owner-side route. If an explicit admin quote cannot be resolved, delivery is rejected without falling back to the selected visitor. Stale, blocked, and malformed visitor-selection controls also return an admin-only notice instead of being forwarded.

When a visitor quotes one of their own messages, a reply mapping uses the visitor ID and quoted message ID to locate the matching admin-side message. Messages from the admin to a visitor create the reverse mapping, so visitors can continue replying to admin messages. A foreign visitor's message ID is never accepted as an owner's message ID.

The Relay Keyboard is Reply Keyboard markup attached to the copied visitor message. Its button text contains a bounded display name, optional username, and unique Telegram ID. The ID prevents equal display names from routing to the same contact. Only an update whose private chat ID is the configured, bound owner can select an active guest, issue block commands, or send admin-side content.

## State and retention

| Table | Stored fields | Purpose / retention |
| --- | --- | --- |
| state | Bound admin ID, invite digest and expiry, update offset, selected guest (Node); selected guest only (Workers, owner from configuration) | Persistent bot ownership and polling state. |
| processed_updates | Update ID and timestamp (Workers only) | Webhook-retry deduplication; deleted after 30 days. |
| guests | Telegram ID, display name, username, last-seen time, most recent visitor-chat message ID | Contact selector. Unblocked entries are removed 30 days after last visitor activity. |
| links | Admin-chat message ID, guest ID, opposite message ID, timestamp | Bidirectional native replies; deleted after 30 days. |
| routes | Legacy route fields | Read-only migration support for databases created by the earlier version; expires after 30 days. |
| blocked | Telegram ID | Persist until an admin explicitly unblocks the visitor. |

The service does not write message text, captions, media, tokens, usernames to process logs, or full Bot API errors to disk. The Bot API and Telegram clients still hold their normal conversation copies. SQLite is not encrypted; use filesystem ownership and a private local volume.

## Delivery and failures

Long polling uses one worker per database directory. The exclusive flock is inherited by the worker. A webhook conflict or a token/username mismatch stops startup before polling. The service never removes an existing webhook for you. The Workers runtime instead registers a webhook with max_connections=1 to preserve update order, verifies the secret-token header on every push, and records each processed update ID so a Telegram retry after a lost response does not relay the message twice.

Telegram's copyMessage success response includes the new destination message ID. Only then does the service create the routing mapping. An explicit 429 response is retried at most once for retry_after between 1 and 20 seconds. Network and malformed-response failures are ambiguous; they are reported and not automatically replayed as a second send.

A local SQLite transaction saves a successfully handled update's message mapping and next polling offset together. On Workers, the processed update ID is claimed in D1 before delivery and released only when delivery fails, so a Telegram retry after a successful send is a no-op instead of a duplicate; the mapping, active guest, and last-message ID then commit in one D1 batch. Telegram cannot join either transaction. Message bodies are never kept as an outbox, which avoids retaining sensitive content.

## Reproducibility and audit

The application has no runtime npm dependencies. package-lock.json records npm's project metadata. CI uses Node 22 and 24, runs syntax checks, tests, and scripts/audit-source.cjs. The audit checks the current working tree, exact Git index blobs, and every blob reachable from local Git refs for credential-shaped values and private runtime file paths. Unstaged Git-ignored local environment files are not read; private paths in the index are rejected. The first public commit should be audited before pushing; later runs also inspect committed history.

The Dockerfile pins the multi-platform Node.js 24.22.1 Bookworm slim manifest by SHA-256 digest. It obtains util-linux from Debian's package repositories during image build; npm is not run inside the container build. The image and Compose set `RELAY_DATA_DIR=/app/var`; the service database, status file, and flock lock therefore use the persistent volume mounted at `/app/var`, including with a read-only container root. The Docker build context allowlist contains only package metadata, the license, and runtime source. For a fully mirrored build, mirror or snapshot the Debian util-linux package source as well as the Docker image.

## Telegram references

- Telegram Bot API: [copyMessage](https://core.telegram.org/bots/api#copymessage), [ReplyKeyboardMarkup](https://core.telegram.org/bots/api#replykeyboardmarkup), [ReplyParameters](https://core.telegram.org/bots/api#replyparameters), [getUpdates](https://core.telegram.org/bots/api#getupdates).
- GNU licensing terms: [GNU AGPL v3.0](https://www.gnu.org/licenses/agpl-3.0.html).
