# Security policy

## Report a vulnerability

Do not post access tokens, private chat data, or unpatched vulnerabilities in public issues. Use GitHub private vulnerability reporting for this repository if it is enabled. Otherwise, contact the maintainer through verified contact options on the GitHub profile linked from the README.

## Credential response

If a BotFather token has appeared in a public post, issue, screenshot, or repository history, revoke it with BotFather immediately and replace it in the private deployment environment. Deleting a published commit does not revoke a token.

## Local data

The runtime directory (Node) or D1 database (Workers) contains Telegram user IDs, display names, usernames, the selected conversation ID, blocked/allowlisted IDs, message-routing IDs, recorded message text/captions with media file_id references, custom groups, read markers, and service status. Media bytes are not stored. Restrict filesystem access to the operator; runtime backups contain personal data too.

CI and offline tests do not read deployment environment files, real bot tokens, chats, or runtime databases. They use a mock API and temporary SQLite data, and never contact Telegram. The deployed service reads its configured bot token and local routing database and exchanges messages through the Telegram Bot API.
