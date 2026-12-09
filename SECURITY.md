# Security Policy

This package decides which user receives which notification, so security reports are taken seriously.

## Supported versions

Security fixes are released for the latest published version.

| Version        | Supported |
| :------------- | :-------- |
| Latest `0.x`   | Yes       |
| Older versions | No        |

## Reporting a vulnerability

**Please don't report security problems in a public issue.** Examples include a way to connect without passing `authenticate`, to receive, list or mark another user's notifications, or to make the server fail or slow down with crafted requests.

Report privately through GitHub instead:

1. Go to the repository's [Security tab](https://github.com/HassanAarish/realtime-notify-kit/security).
2. Click **Report a vulnerability**.
3. Describe the problem, the affected version, and how to reproduce it.

You should hear back within 7 days. Once confirmed, a fix is released as soon as possible, and you'll be credited in the changelog unless you'd rather not be.

## Using it safely

- **Verify the token properly in `authenticate`** (signature and expiry), and return `null` for anything you don't recognise.
- **Send tokens in the socket's `auth`, not in the URL,** so they don't end up in logs.
- **Set Socket.IO's `cors` option** to your own site's origin.
- **Don't put secrets in notifications.** They're stored, and shown in the browser.
- **Use a shared, persistent store in production** (`MongoStore` or your own). `MemoryStore` forgets everything on restart.
