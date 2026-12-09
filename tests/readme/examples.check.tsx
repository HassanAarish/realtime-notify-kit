/**
 * The README's examples, type-checked by `npm run typecheck` so they can't go out of date.
 * Never run: things your app would have are only declared.
 */
import { createServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import express from "express";
import jwt from "jsonwebtoken";
import { MongoClient } from "mongodb";
import { createClient } from "redis";
import { Server } from "socket.io";
import { io as connect } from "socket.io-client";
import { MongoStore, Notifier, type NotificationStore } from "../../src/index.js";
import { NotificationClient } from "../../src/client/index.js";
import { useNotifications, useOnNotification } from "../../src/react/index.js";

declare function showToast(text: string): void;
declare function getToken(): string;

// ---- Server ----
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "https://app.example.com" } });
const db = new MongoClient(process.env.MONGO_URL!).db("app");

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

// Anywhere in your app:
await notifier.notify("user-42", {
  type: "book.available",
  title: "Your book is ready",
  body: "“Dune” is waiting for you at the front desk.",
  data: { bookId: "b-17" },
});

httpServer.listen(3000);

// ---- Several servers ----
const pub = createClient({ url: process.env.REDIS_URL });
const sub = pub.duplicate();
await Promise.all([pub.connect(), sub.connect()]);
io.adapter(createAdapter(pub, sub));

// ---- Browser ----
const socket = connect("https://api.example.com/notifications", { auth: { token: getToken() } });
export const client = new NotificationClient(socket);

client.subscribe(({ notifications, unreadCount, status }) => {
  console.log(status, unreadCount, notifications.length);
});
client.onNotification((n) => showToast(n.title ?? n.type));

// ---- React ----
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

// ---- Your own store: the interface to implement ----
export const myStore: Pick<NotificationStore, "unreadCount"> = {
  async unreadCount(userId) {
    void userId;
    return 0;
  },
};
