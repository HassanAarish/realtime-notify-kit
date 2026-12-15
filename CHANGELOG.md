# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-15

### Fixed

- After a reconnect, notifications could go missing for good: when more arrived while offline than fit in one page, the ones between the new page and the older loaded ones were never loaded, and `hasMore` turned false. The client now drops the older ones in that case, so `loadMore()` loads everything in order.
- A `notify` and a `markRead` for the same user at the same moment could leave tabs showing a notification as unread, with the wrong badge count, although it was read. Changes for one user now run one after the other on each server.
- An error thrown by `authenticate` was silently swallowed. It now goes to `onError`.
- `MongoStore.ensureIndexes` failed with IndexOptionsConflict once `expireAfterDays` changed. It now replaces the TTL index. It also refuses an `expireAfterDays` that isn't a positive number.
- A notification's `createdAt` could differ slightly from the time in its id.
- An `onError` that throws no longer breaks the request being answered.

### Added

- `AuthUnavailableError`: throw it from `authenticate` when the user can't be checked right now (for example, the database is down). The socket is refused with `"server-error"` instead of `"unauthorized"`, and `NotificationClient` reconnects by itself after 1, 2, 4… seconds (at most 30) instead of asking the user to sign in.
- `MongoCollectionLike` has an optional `dropIndex`, used to replace the TTL index.

## [0.1.1] - 2026-12-11

### Fixed

- `package.json` now has `"main"`, so tools that don't read `"exports"` (older bundlers and test runners), and `require()` of the package's folder, can find the package. Normal `import` and `require()` already worked.

## [0.1.0] - 2026-12-09

First release.

### Added

- `Notifier` (server), on your Socket.IO server:
  - `notify` saves a notification, then sends it to every connected tab and device of the user; `notifyMany` sends one to several users.
  - `list`, `unreadCount`, `markRead` (which updates all the user's tabs), `deleteAll` and `isOnline`.
  - Sockets must pass your `authenticate` function first; refused sockets only see `"unauthorized"`. Users only reach their own notifications.
  - Its own namespace (`/notifications` by default), and checks on every browser request (malformed requests refused, page size capped, at most 500 ids per request).
- `NotificationClient` (`realtime-notify-kit/client`), for any framework: the list (newest first, without duplicates), unread count, connection status and paging. It loads the newest page on every (re)connect, follows read changes from other tabs, and updates at once when marking read.
- React hooks (`realtime-notify-kit/react`): `useNotifications` and `useOnNotification`.
- Several servers through Socket.IO's Redis adapter, tested with two servers and a real Redis.
- Stores: `MongoStore` (official driver or Mongoose, with `ensureIndexes` and an optional TTL) and `MemoryStore` (tests), plus the `NotificationStore` interface for any other database.
- Notification ids that sort by creation time as plain strings, and always increase within a `Notifier`, even within one millisecond.
- No dependencies of its own: `socket.io`, `socket.io-client` and `react` are optional peer dependencies. ES module build with type definitions for ES module and CommonJS projects; it can also be loaded with `require()` on Node.js 20.19+.

[Unreleased]: https://github.com/HassanAarish/realtime-notify-kit/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/HassanAarish/realtime-notify-kit/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/HassanAarish/realtime-notify-kit/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/HassanAarish/realtime-notify-kit/releases/tag/v0.1.0
