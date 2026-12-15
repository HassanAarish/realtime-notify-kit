import { describe, expect, test, vi } from "vitest";
import { NotificationClient } from "../src/client/index.js";
import { FakeSocket, TIMEOUT, flush, makeClient, notifications } from "./fake-socket.js";

describe("NotificationClient", () => {
  test("loads the first page when created on a connected socket", async () => {
    const socket = new FakeSocket();
    const page = notifications(3);
    socket.respond = () => ({ ok: true, notifications: page, hasMore: true, unreadCount: 7 });
    const { client } = makeClient(socket, { pageSize: 3 });
    await flush();
    expect(socket.sent).toEqual([{ event: "notifications:list", payload: { limit: 3 } }]);
    expect(client.getState()).toMatchObject({ status: "connected", notifications: page, unreadCount: 7, hasMore: true, loading: false });
  });

  test("waits for the connection on a socket that isn't connected yet", async () => {
    const socket = new FakeSocket();
    socket.connected = false;
    const { client } = makeClient(socket);
    expect(client.getState().status).toBe("connecting");
    expect(socket.sent).toEqual([]);
    socket.connected = true;
    socket.serverEmit("connect");
    await flush();
    expect(client.getState().status).toBe("connected");
    expect(socket.sent).toHaveLength(1);
  });

  test("getState returns the same object until something changes", async () => {
    const { client, socket } = makeClient();
    await flush();
    const before = client.getState();
    expect(client.getState()).toBe(before);
    socket.serverEmit("notification", { notification: notifications(1)[0], unreadCount: 1 });
    expect(client.getState()).not.toBe(before);
  });

  test("a new notification goes first, once, and listeners hear about it", async () => {
    const { client, socket } = makeClient();
    await flush();
    const onState = vi.fn();
    const onNew = vi.fn();
    client.subscribe(onState);
    client.onNotification(onNew);
    const [newer, older] = notifications(2);
    socket.serverEmit("notification", { notification: older, unreadCount: 1 });
    socket.serverEmit("notification", { notification: newer, unreadCount: 2 });
    socket.serverEmit("notification", { notification: newer, unreadCount: 2 }); // delivered twice
    expect(client.getState().notifications).toEqual([newer, older]);
    expect(client.getState().unreadCount).toBe(2);
    expect(onNew).toHaveBeenCalledTimes(3);
    expect(onState).toHaveBeenCalled();
  });

  test("markRead updates at once, then takes the server's count", async () => {
    const socket = new FakeSocket();
    const page = notifications(3);
    socket.respond = (event) =>
      event === "notifications:list"
        ? { ok: true, notifications: page, hasMore: false, unreadCount: 3 }
        : { ok: true, unreadCount: 1 };
    const { client } = makeClient(socket);
    await flush();

    const done = client.markRead([page[0]!.id, page[1]!.id]);
    expect(client.getState().unreadCount).toBe(1); // before the server answers
    expect(client.getState().notifications.filter((n) => n.readAt !== null)).toHaveLength(2);
    await done;
    expect(socket.sent.at(-1)).toEqual({ event: "notifications:mark-read", payload: { ids: [page[0]!.id, page[1]!.id] } });
  });

  test("markRead skips ids that are already read or unknown", async () => {
    const { client, socket } = makeClient();
    await flush();
    await client.markRead("not-loaded");
    expect(socket.sent.filter((s) => s.event === "notifications:mark-read")).toEqual([]);
  });

  test("if marking read fails, it reloads what the server has", async () => {
    const socket = new FakeSocket();
    const page = notifications(2);
    socket.respond = (event) =>
      event === "notifications:list"
        ? { ok: true, notifications: page, hasMore: false, unreadCount: 2 }
        : { ok: false, error: "server-error" };
    const { client } = makeClient(socket);
    await flush();
    await client.markAllRead();
    expect(client.getState().unreadCount).toBe(2); // back to the server's count
    expect(socket.sent.map((s) => s.event)).toEqual(["notifications:list", "notifications:mark-read", "notifications:list"]);
  });

  test("a read event from another tab updates the list and count", async () => {
    const socket = new FakeSocket();
    const page = notifications(3);
    socket.respond = () => ({ ok: true, notifications: page, hasMore: false, unreadCount: 3 });
    const { client } = makeClient(socket);
    await flush();
    socket.serverEmit("notifications:read", { ids: [page[2]!.id], readAt: "2026-12-09T13:00:00.000Z", unreadCount: 2 });
    expect(client.getState().notifications[2]!.readAt).toBe("2026-12-09T13:00:00.000Z");
    socket.serverEmit("notifications:read", { ids: "all", readAt: "2026-12-09T13:01:00.000Z", unreadCount: 0 });
    expect(client.getState().notifications.map((n) => n.readAt)).toEqual([
      "2026-12-09T13:01:00.000Z",
      "2026-12-09T13:01:00.000Z",
      "2026-12-09T13:00:00.000Z",
    ]);
  });

  test("a reconnect merges the newest page with what's loaded, keeping older pages", async () => {
    const socket = new FakeSocket();
    const all = notifications(30); // newest first
    socket.respond = (_event, payload) => {
      const { before } = payload as { before?: string };
      const start = before ? all.findIndex((n) => n.id === before) + 1 : 0;
      return { ok: true, notifications: all.slice(start, start + 10), hasMore: start + 10 < all.length, unreadCount: 30 };
    };
    const { client } = makeClient(socket, { pageSize: 10 });
    await flush();
    await client.loadMore();
    expect(client.getState().notifications).toHaveLength(20);

    socket.serverEmit("disconnect");
    expect(client.getState().status).toBe("disconnected");
    socket.serverEmit("connect");
    await flush();
    expect(client.getState().notifications).toHaveLength(20);
    expect(client.getState().hasMore).toBe(true);
  });

  /** A fake server holding `all` (newest first), answering pages of `before`/`limit` like the Notifier. */
  function pagingServer(socket: FakeSocket, all: { current: ReturnType<typeof notifications> }) {
    socket.respond = (_event, payload) => {
      const { before, limit } = payload as { before?: string; limit: number };
      const older = before ? all.current.filter((n) => n.id < before) : all.current;
      return { ok: true, notifications: older.slice(0, limit), hasMore: older.length > limit, unreadCount: all.current.length };
    };
  }

  test("a reconnect after more notifications than one page leaves no gap", async () => {
    const socket = new FakeSocket();
    const all = { current: notifications(30) };
    pagingServer(socket, all);
    const { client } = makeClient(socket, { pageSize: 10 });
    await flush();
    await client.loadMore();
    expect(client.getState().notifications).toHaveLength(20); // ids 29 … 10

    socket.serverEmit("disconnect");
    all.current = notifications(45); // 15 more arrive while offline: ids 44 … 30
    socket.serverEmit("connect");
    await flush();
    // The newest page is 44 … 35; 34 … 30 aren't known yet, so the older ones are dropped.
    expect(client.getState().notifications.map((n) => n.type)).toEqual(notifications(10, 35).map((n) => n.type));
    expect(client.getState().hasMore).toBe(true);

    while (client.getState().hasMore) await client.loadMore();
    expect(client.getState().notifications.map((n) => n.type)).toEqual(all.current.map((n) => n.type));
  });

  test("a reconnect whose page reaches what was shown keeps the older pages", async () => {
    const socket = new FakeSocket();
    const all = { current: notifications(30) };
    pagingServer(socket, all);
    const { client } = makeClient(socket, { pageSize: 10 });
    await flush();
    await client.loadMore();

    socket.serverEmit("disconnect");
    all.current = notifications(35); // 5 more: the newest page (34 … 25) overlaps what's shown
    socket.serverEmit("connect");
    await flush();
    expect(client.getState().notifications.map((n) => n.type)).toEqual(notifications(25, 10).map((n) => n.type));
    expect(client.getState().hasMore).toBe(true);
  });

  test("a notification that arrives live during the reconnect page isn't dropped by the gap check", async () => {
    const socket = new FakeSocket();
    const all = { current: notifications(10) };
    pagingServer(socket, all);
    const { client } = makeClient(socket, { pageSize: 5 });
    await flush();

    socket.serverEmit("disconnect");
    all.current = notifications(30); // 20 more while offline
    let answer!: (value: unknown) => void;
    const respond = socket.respond;
    socket.respond = (event, payload) => new Promise((resolve) => (answer = () => resolve(respond(event, payload))));
    socket.serverEmit("connect");
    const live = notifications(1, 30)[0]!;
    socket.serverEmit("notification", { notification: live, unreadCount: 31 });
    answer(undefined);
    await flush();
    expect(client.getState().notifications[0]).toEqual(live);
    expect(client.getState().notifications.map((n) => n.type)).toEqual([live, ...notifications(5, 25)].map((n) => n.type));
    expect(client.getState().hasMore).toBe(true);
  });

  test("a page answer that arrives after a newer notification doesn't undo it", async () => {
    // The server read the page and count (0), then a notification was sent, then the page answer arrived.
    const socket = new FakeSocket();
    let answer!: (value: unknown) => void;
    socket.respond = () => new Promise((resolve) => (answer = resolve));
    const { client } = makeClient(socket);
    const fresh = notifications(1)[0]!;

    socket.serverEmit("notification", { notification: fresh, unreadCount: 1 });
    answer({ ok: true, notifications: [], hasMore: false, unreadCount: 0 });
    await flush();
    expect(client.getState().unreadCount).toBe(1);
    expect(client.getState().notifications).toEqual([fresh]);
  });

  test("a page answer that arrives after another tab read a notification doesn't mark it unread again", async () => {
    const socket = new FakeSocket();
    const [n] = notifications(1);
    socket.respond = () => ({ ok: true, notifications: [n], hasMore: false, unreadCount: 1 });
    const { client } = makeClient(socket);
    await flush();

    let answer!: (value: unknown) => void;
    socket.respond = () => new Promise((resolve) => (answer = resolve));
    const refreshing = client.refresh();
    socket.serverEmit("notifications:read", { ids: [n!.id], readAt: "2026-12-09T13:00:00.000Z", unreadCount: 0 });
    answer({ ok: true, notifications: [n], hasMore: false, unreadCount: 1 }); // read before the other tab's change
    await refreshing;
    expect(client.getState().unreadCount).toBe(0);
    expect(client.getState().notifications[0]!.readAt).toBe("2026-12-09T13:00:00.000Z");
  });

  test("a page answer still adds notifications it didn't have, even when it's older", async () => {
    const socket = new FakeSocket();
    let answer!: (value: unknown) => void;
    socket.respond = () => new Promise((resolve) => (answer = resolve));
    const { client } = makeClient(socket);
    const [newest, ...older] = notifications(3);
    socket.serverEmit("notification", { notification: newest, unreadCount: 3 });
    answer({ ok: true, notifications: older, hasMore: false, unreadCount: 2 });
    await flush();
    expect(client.getState().notifications).toEqual([newest, ...older]);
    expect(client.getState().unreadCount).toBe(3);
  });

  test("a mark-read answer that arrives after a newer notification doesn't undo its count", async () => {
    const socket = new FakeSocket();
    const page = notifications(2);
    socket.respond = () => ({ ok: true, notifications: page, hasMore: false, unreadCount: 2 });
    const { client } = makeClient(socket);
    await flush();

    let answer!: (value: unknown) => void;
    socket.respond = () => new Promise((resolve) => (answer = resolve));
    const marking = client.markRead(page[0]!.id);
    socket.serverEmit("notification", { notification: notifications(1, 10)[0], unreadCount: 2 });
    answer({ ok: true, unreadCount: 1 }); // counted before the new notification
    await marking;
    expect(client.getState().unreadCount).toBe(2);
  });

  test("requests report timeout and offline errors instead of hanging", async () => {
    const socket = new FakeSocket();
    socket.respond = () => TIMEOUT;
    const { client } = makeClient(socket);
    await flush();
    expect(client.getState()).toMatchObject({ error: "timeout", loading: false });

    socket.connected = false;
    await client.refresh();
    expect(client.getState().error).toBe("offline");
  });

  test("connection errors set the status", () => {
    const { client, socket } = makeClient();
    socket.serverEmit("connect_error", new Error("unauthorized"));
    expect(client.getState().status).toBe("unauthorized");
    socket.serverEmit("connect_error", new Error("xhr poll error"));
    expect(client.getState().status).toBe("error");
  });

  test("a server-error refusal reconnects after 1, 2, 4 … seconds; unauthorized doesn't", () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      socket.connected = false;
      socket.active = false; // Socket.IO won't retry a connection the server refused
      const { client } = makeClient(socket);

      socket.serverEmit("connect_error", new Error("server-error"));
      expect(client.getState().status).toBe("error");
      vi.advanceTimersByTime(999);
      expect(socket.connects).toBe(0);
      vi.advanceTimersByTime(1);
      expect(socket.connects).toBe(1);

      socket.serverEmit("connect_error", new Error("server-error"));
      vi.advanceTimersByTime(1999);
      expect(socket.connects).toBe(1);
      vi.advanceTimersByTime(1);
      expect(socket.connects).toBe(2);

      // Connected again: the backoff starts over.
      socket.serverEmit("connect");
      socket.serverEmit("connect_error", new Error("server-error"));
      vi.advanceTimersByTime(1000);
      expect(socket.connects).toBe(3);

      socket.serverEmit("connect_error", new Error("unauthorized"));
      vi.advanceTimersByTime(60_000);
      expect(socket.connects).toBe(3);
      expect(client.getState().status).toBe("unauthorized");
    } finally {
      vi.useRealTimers();
    }
  });

  test("no extra reconnect when Socket.IO is reconnecting itself, or after destroy", () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      socket.connected = false;
      const { client } = makeClient(socket);
      socket.serverEmit("connect_error", new Error("server-error")); // active: Socket.IO retries
      vi.advanceTimersByTime(60_000);
      expect(socket.connects).toBe(0);

      socket.active = false;
      socket.serverEmit("connect_error", new Error("server-error"));
      client.destroy();
      vi.advanceTimersByTime(60_000);
      expect(socket.connects).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("unsubscribing and destroy stop all updates and socket listeners", async () => {
    const { client, socket } = makeClient();
    await flush();
    const listener = vi.fn();
    const stop = client.subscribe(listener);
    stop();
    socket.serverEmit("notification", { notification: notifications(1)[0], unreadCount: 1 });
    expect(listener).not.toHaveBeenCalled();

    expect(socket.listenerCount()).toBe(5);
    client.destroy();
    expect(socket.listenerCount()).toBe(0);
  });

  test("needs a socket", () => {
    expect(() => new NotificationClient(undefined as never)).toThrow(/needs a socket.io-client socket/);
  });
});
