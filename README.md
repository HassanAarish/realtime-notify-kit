# realtime-notify-kit

[![npm version](https://img.shields.io/npm/v/realtime-notify-kit.svg)](https://www.npmjs.com/package/realtime-notify-kit)
[![CI](https://github.com/HassanAarish/realtime-notify-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/HassanAarish/realtime-notify-kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://github.com/HassanAarish/realtime-notify-kit/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/types-included-blue.svg)](https://www.typescriptlang.org/)

**Real-time notifications for Node.js and React, with Socket.IO.** Send a notification from anywhere in your backend; it appears in every open tab of that user at once, and users who were offline get it when they come back.

```ts
// Server
await notifier.notify(userId, { type: "book.available", title: "Your book is ready" });
```

```tsx
// React
const { notifications, unreadCount, markRead } = useNotifications(client);
```

## What it handles

- 🔐 **Signed-in sockets only:** your `authenticate` function (for example, a JWT check) runs before a socket gets anything, and users only ever see their own notifications.
- 📱 **Every tab and device:** one `notify` reaches all of a user's open connections.
- 📴 **Offline users catch up:** notifications are saved first, then sent. Whoever wasn't connected gets them on their next (re)connect, in order.
- ✅ **Read state everywhere:** marking a notification read in one tab updates the list and badge in all the others.
- 🖥️ **Several servers:** with Socket.IO's Redis adapter, a notification sent from one server reaches users connected to any server.
- ⚛️ **React hook and plain client:** `useNotifications()` for React, or `NotificationClient` for any framework. Updates at once when marking read, with paging for older notifications.
- 🗄️ **Your database:** MongoDB, or your own with a five-method interface.
- 📦 **No dependencies of its own.** Uses your `socket.io`, `socket.io-client` and `react`. Fully typed, ESM and CommonJS.

## Contents

- [Installation](#installation)
- [Server](#server)
- [Browser](#browser)
- [React](#react)
- [Several servers (Redis)](#several-servers-redis)
- [Stores](#stores)
- [API](#api)
- [Security notes](#security-notes)
- [Protocol](#protocol)
- [Contributing](#contributing)

## Installation

```bash
# Server
npm install realtime-notify-kit socket.io

# Browser (and React)
npm install realtime-notify-kit socket.io-client
```

Requires Node.js 20.19 or newer on the server, Socket.IO 4.4 or newer, and React 18 or newer for the hook.

## Server

Create a `Notifier` with your Socket.IO server, a store, and a function that says which user a socket belongs to:

```ts
import { createServer } from "node:http";
import express from "express";
import jwt from "jsonwebtoken";
import { Server } from "socket.io";
import { Notifier, MongoStore } from "realtime-notify-kit";

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "https://app.example.com" } });

const store = new MongoStore(db.collection("notifications"));
await store.ensureIndexes({ expireAfterDays: 90 });

const notifier = new Notifier({
  io,
  store,
  // Which user is this socket? Here: the same JWT your API uses.
  authenticate: (socket) => {
    const { sub } = jwt.verify(socket.handshake.auth.token, process.env.JWT_SECRET!) as jwt.JwtPayload;
    return sub ?? null;
  },
});

httpServer.listen(3000);
```

Then send notifications from anywhere in your backend, such as a route, a job or a message consumer:

```ts
await notifier.notify("user-42", {
  type: "book.available",
  title: "Your book is ready",
  body: "“Dune” is waiting for you at the front desk.",
  data: { bookId: "b-17" },
});
```

`type` is required, for your own code to tell notifications apart; `title`, `body` and `data` are optional. Notifications use their own Socket.IO namespace (`/notifications` by default), so they don't mix with your other socket events.

## Browser

Connect to the notifications namespace with the user's token, and give the socket to a `NotificationClient`:

```ts
import { io } from "socket.io-client";
import { NotificationClient } from "realtime-notify-kit/client";

const socket = io("https://api.example.com/notifications", { auth: { token: getToken() } });
export const client = new NotificationClient(socket);

client.subscribe(({ notifications, unreadCount, status }) => {
  console.log(status, unreadCount, notifications.length);
});
client.onNotification((n) => showToast(n.title ?? n.type));
```

The client loads the newest page on every (re)connect, keeps the list newest first without duplicates, and follows read changes from the user's other tabs, and deletions by `deleteAll` on the server. Its state:

| Field           | Description |
| :-------------- | :---------- |
| `notifications` | Loaded notifications, newest first |
| `unreadCount`   | Unread notifications, including ones not loaded yet |
| `status`        | `"connecting"`, `"connected"`, `"disconnected"`, `"unauthorized"` or `"error"`. After a `"server-error"` refusal (see `AuthUnavailableError`), the client reconnects by itself after 1, 2, 4… seconds, up to 30 |
| `hasMore`       | Whether `loadMore()` can load older notifications |
| `loading`       | Whether a page is loading (`refresh()`, `loadMore()` or a reconnect), until every page request has answered |
| `error`         | The last request error (`"timeout"`, `"offline"`, `"server-error"`…), or `null` |

And its actions: `markRead(id | ids)`, `markAllRead()`, `loadMore()`, `refresh()` and `destroy()`. `markRead` and `markAllRead` update the state at once, then take the server's count; if the server refuses, the client reloads what the server has. `markRead` also accepts ids that aren't loaded: they're marked on the server, and the count updates when it answers. Calling `loadMore()` again while a page is loading returns the same promise instead of loading that page twice; during a `refresh()` it waits for the refresh first.

## React

Create the client once (in a module, or a context), then use the hooks in any component:

```tsx
import { useNotifications, useOnNotification } from "realtime-notify-kit/react";

export function NotificationBell() {
  const { notifications, unreadCount, status, hasMore, markRead, markAllRead, loadMore } = useNotifications(client);
  useOnNotification(client, (n) => showToast(n.title ?? n.type));

  return (
    <div>
      <button onClick={() => void markAllRead()}>
        🔔 {unreadCount > 0 && <span className="badge">{unreadCount}</span>}
      </button>
      {status === "disconnected" && <p>Offline. Reconnecting…</p>}
      <ul>
        {notifications.map((n) => (
          <li key={n.id} className={n.readAt ? "" : "unread"} onClick={() => void markRead(n.id)}>
            <strong>{n.title}</strong> {n.body}
          </li>
        ))}
      </ul>
      {hasMore && <button onClick={() => void loadMore()}>Older notifications</button>}
    </div>
  );
}
```

`useNotifications` re-renders only when the state changes (it uses `useSyncExternalStore`). `useOnNotification` always calls your latest handler, so an inline function is fine.

These examples are type-checked in the repository ([tests/readme/examples.check.tsx](tests/readme/examples.check.tsx)).

## Several servers (Redis)

With more than one server, give Socket.IO the [Redis adapter](https://socket.io/docs/v4/redis-adapter/). Nothing else changes: `notify` on any server reaches the user on whichever server they're connected to, read changes reach all their tabs, and `isOnline` sees every server.

```ts
import { createAdapter } from "@socket.io/redis-adapter";
import { createClient } from "redis";

const pub = createClient({ url: process.env.REDIS_URL });
const sub = pub.duplicate();
await Promise.all([pub.connect(), sub.connect()]);
io.adapter(createAdapter(pub, sub));
```

Use a store shared by all servers too, such as `MongoStore`. CI tests this with two servers and a real Redis.

## Stores

### MongoDB

```ts
const store = new MongoStore(db.collection("notifications"));
await store.ensureIndexes({ expireAfterDays: 90 }); // once at startup; safe to repeat
```

Works with the official `mongodb` driver and with Mongoose (`mongoose.connection.collection("notifications")`). `ensureIndexes` creates the indexes the queries need, and with `expireAfterDays`, a TTL index that deletes old notifications automatically. Changing `expireAfterDays` later replaces that index on the next start.

### Your own database

Implement `NotificationStore`: `add`, `list` (newest first, with `limit`, `before` and `unreadOnly`), `markRead`, `unreadCount` and `deleteAll`, each for one user. Notification ids sort by creation time as plain strings, so "newest first" is a descending sort on the id, and `before` is "id less than". The shared contract in [tests/store-contract.ts](tests/store-contract.ts) checks every rule.

### In memory

`new MemoryStore()` is for tests only: it forgets everything on restart and isn't shared between servers.

## API

### `new Notifier(options)`

| Option          | Default            | Description |
| :-------------- | :----------------- | :---------- |
| `io`            | **Required**       | Your Socket.IO `Server` |
| `store`         | **Required**       | `MongoStore`, your own, or `MemoryStore` for tests |
| `authenticate`  | **Required**       | `(socket) => userId \| null`, sync or async. `null`, an empty value or a thrown error refuses the socket as `"unauthorized"`. Throw an `AuthUnavailableError` when the user can't be checked right now (see below) |
| `namespace`     | `"/notifications"` | The Socket.IO namespace to use |
| `maxPageSize`   | `100`              | Largest page a client can ask for |
| `onError`       | -                  | Called when a socket request fails, e.g. the database is down, and with any error thrown by `authenticate` |

#### When checking the user fails for a moment

If `authenticate` can't reach your database or token service, the user isn't necessarily signed out. Throw an `AuthUnavailableError`: the socket is refused with `"server-error"` instead of `"unauthorized"`, the error goes to `onError`, and `NotificationClient` reconnects on its own after 1, 2, 4… seconds (at most 30) instead of asking the user to sign in again.

```ts
import { AuthUnavailableError } from "realtime-notify-kit";

authenticate: async (socket) => {
  let session;
  try {
    session = await sessions.find(socket.handshake.auth.token);
  } catch (error) {
    throw new AuthUnavailableError("session store unreachable", { cause: error });
  }
  return session?.userId ?? null; // not signed in: "unauthorized"
},
```

Other thrown errors, such as `jwt.verify()` rejecting an expired token, still mean `"unauthorized"`.

### `Notifier` methods

| Method | Description |
| :----- | :---------- |
| `notify(userId, { type, title?, body?, data? })` | Saves and sends a notification. Returns it |
| `notifyMany(userIds, input)` | The same notification to several users, each with their own copy. Returns the copies; if some users fail, throws a `NotifyManyError` (see below) |
| `list(userId, { limit?, before?, unreadOnly? })` | A page, newest first: `{ notifications, hasMore }` |
| `unreadCount(userId)` | How many are unread |
| `markRead(userId, ids \| "all")` | Marks read and updates all the user's tabs. Returns `{ unreadCount }` |
| `deleteAll(userId)` | Deletes all of a user's notifications, e.g. when the account is deleted, and empties the list in all the user's tabs |
| `isOnline(userId)` | Whether the user has a connected tab or device, on any server |

`notify`, `markRead` and `deleteAll` for the same user run one after the other on each server, so every tab gets their updates in an order that matches the database.

#### When `notifyMany` fails for some users

`notifyMany` doesn't stop at the first failure: everyone it can notify is notified. If some fail (for example, the database refused one insert), it throws a `NotifyManyError`, an `AggregateError` with the copies that were sent in `notifications` and the users that failed in `failures`, so you can retry just those:

```ts
import { NotifyManyError } from "realtime-notify-kit";

const input = { type: "maintenance", title: "Down for maintenance at 22:00" };
try {
  await notifier.notifyMany(userIds, input);
} catch (error) {
  if (!(error instanceof NotifyManyError)) throw error;
  console.warn(error.message); // "… notifyMany failed for 2 of 50 users."
  await notifier.notifyMany(error.failures.map((f) => f.userId), input); // f.error says why
}
```

An empty user id or an input without `type` throws a `TypeError` before anyone is notified.

### `new NotificationClient(socket, options?)`

| Option      | Default | Description |
| :---------- | :------ | :---------- |
| `pageSize`  | `20`    | Notifications per page |
| `timeoutMs` | `10000` | How long to wait for the server to answer |

## Security notes

- **Authenticate every socket.** `authenticate` runs before the socket joins anything; return `null` for anyone you don't recognise. The client sees only `"unauthorized"` (or `"server-error"` for an `AuthUnavailableError`), never your error details.
- **Users only reach their own notifications.** The user id comes from `authenticate`, never from what the browser sends, so a user can't list or mark another user's notifications.
- **Don't put secrets in notifications.** They're stored, and shown in the browser.
- **Send tokens in `auth`, not in the URL,** as in the examples, so they don't end up in server logs.
- **Requests from browsers are checked:** malformed requests are refused, pages are capped at `maxPageSize`, and one request marks at most 500 ids.

Found a security problem? Please report it privately, see [SECURITY.md](SECURITY.md).

## Protocol

Not using JavaScript on the client, such as a native mobile app? These are the Socket.IO events in the notifications namespace (also exported as `EVENTS`):

| Event | Direction | Payload |
| :---- | :-------- | :------ |
| `notification` | server → client | `{ notification, unreadCount }` |
| `notifications:read` | server → client | `{ ids: string[] \| "all", readAt, unreadCount }` |
| `notifications:deleted` | server → client | `{ ids: "all", unreadCount: 0 }`: the user's notifications were deleted (`deleteAll`); empty the list |
| `notifications:list` | client → server, with ack | `{ limit?, before?, unreadOnly? }` → `{ ok, notifications, hasMore, unreadCount }` |
| `notifications:mark-read` | client → server, with ack | `{ ids }` or `{ all: true }` → `{ ok, unreadCount }` |

Failed requests answer `{ ok: false, error }`, with `error` being `"invalid-request"` or `"server-error"`.

## Contributing

Bug reports, new stores, documentation and tests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), and the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © Aarish Jafri
