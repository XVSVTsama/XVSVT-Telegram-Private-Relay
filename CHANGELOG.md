# Changelog

## Unreleased

- Add a Cloudflare Workers runtime: secret-checked Telegram webhook, D1 routing state with processed-update deduplication, configured owner ID, and daily Cron retention cleanup.
- Extract the routing core shared by the Node and Workers runtimes; Node keeps long polling, invite binding, and local SQLite.
- Add Wrangler configuration, a D1 migration, a webhook registration script, and offline Workers tests.
- Add guest human verification: Cloudflare Turnstile on Workers and an arithmetic challenge on Node, both disableable with CAPTCHA_MODE=off.
- Claim processed update IDs before delivery on Workers, merge D1 round trips, and add guest/link indexes.
- Add owner allowlist/blocklist and verification-TTL commands by ID or @username, /help4owner, a hideable guest-list keyboard, and /resetdb full-database reset with chat-message deletion.
- Add the owner-only Web App pseudo-chat on Workers: custom groups, unread badges, recorded history, sending every relayable type, synchronized deletion, three-level export, and full administration; guest messages no longer enter the admin chat, which keeps one auto-refreshing unread summary notification.

## 1.0.0 — 2026-12-13

- Publish a self-hosted, dependency-free Telegram private-message relay.
- Add Reply Keyboard guest switching and native reply routing.
- Add single-instance long polling, persistent SQLite routing, invite-only owner binding, blocking, and retention cleanup.
- Add container deployment, private data exclusions, mock-based tests, CI, and a source-secret audit.
- Reject unresolved admin quotes and stale visitor buttons; align container persistence and scan staged/index PKCS#8 and PGP private keys.
- Build the pinned container in CI and verify private state persistence with networking disabled and a read-only root filesystem.
