# Contributing

- Open an issue for a reproducible bug or a narrowly scoped proposal.
- Keep the runtime dependency-free. Node built-ins provide the test runner and SQLite.
- Never include real bot tokens, Telegram IDs from live deployments, private messages, databases, logs, or completed environment files in issues, pull requests, fixtures, or commits.
- Add a mock-based regression test for every routing or security change. Tests must not contact Telegram.
- Before proposing a change, run `npm ci --ignore-scripts --no-audit --no-fund`, `npm run check`, `npm test`, and `npm run audit`.
- Do not add a dependency without explaining why a Node.js built-in is insufficient.
- Preserve both README setup instructions when changing deployment behavior.
- By submitting a contribution, you agree it may be distributed under AGPL-3.0-only.
