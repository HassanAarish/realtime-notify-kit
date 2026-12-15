import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AuthUnavailableError,
  EVENTS,
  MemoryStore,
  Notifier,
  NotifyManyError,
  type ListResponse,
  type MarkReadResponse,
  type NotificationStore,
} from "../src/index.js";
import { TOKENS, startServer, waitFor, sleep } from "./helpers.js";

type TestServer = Awaited<ReturnType<typeof startServer>>;
let server: TestServer;

afterEach(async () => {
  await server?.close();
});

/** Emits a raw request and waits for the acknowledgement. */
function request<T>(socket: ReturnType<TestServer["socket"]>, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

describe("connecting", () => {
  test("a signed-in user connects", async () => {
    server = await startServer();
    const client = server.client("token-alice");
    await waitFor(() => expect(client.getState().status).toBe("connected"));
  });

  test("a socket without a valid token is refused as unauthorized", async () => {
    server = await startServer();
    const noToken = server.client(undefined as never);
    const badToken = server.client("token-mallory");
    await waitFor(() => expect(noToken.getState().status).toBe("unauthorized"));
    await waitFor(() => expect(badToken.getState().status).toBe("unauthorized"));
  });

  test("an authenticate function that throws refuses the socket, without leaking the error", async () => {
    const onError = vi.fn();
    server = await startServer({
      onError,
      authenticate: () => {
        throw new Error("jwt malformed: secret details");
      },
    });
    const socket = server.socket("token-alice");
    const error = await new Promise<Error>((resolve) => socket.on("connect_error", resolve));
    expect(error.message).toBe("unauthorized");
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "jwt malformed: secret details" }));
  });

  test("AuthUnavailableError refuses with server-error, so the client retries instead of asking to sign in", async () => {
    const onError = vi.fn();
    let down = true;
    server = await startServer({
      onError,
      authenticate: async (socket) => {
        if (down) throw new AuthUnavailableError("session store unreachable");
        return TOKENS[socket.handshake.auth.token as string] ?? null;
      },
    });
    const raw = server.socket("token-alice");
    const error = await new Promise<Error>((resolve) => raw.on("connect_error", resolve));
    expect(error.message).toBe("server-error");
    expect(onError).toHaveBeenCalledWith(expect.any(AuthUnavailableError));

    // NotificationClient shows "error", then reconnects by itself (after 1 s) once the store is back.
    const client = server.client("token-alice");
    await waitFor(() => expect(client.getState().status).toBe("error"));
    down = false;
    await waitFor(() => expect(client.getState().status).toBe("connected"), 3000);
  });

  test("an onError that throws doesn't stop the refusal", async () => {
    server = await startServer({
      onError: () => {
        throw new Error("logging failed");
      },
      authenticate: () => {
        throw new AuthUnavailableError();
      },
    });
    const socket = server.socket("token-alice");
    const error = await new Promise<Error>((resolve) => socket.on("connect_error", resolve));
    expect(error.message).toBe("server-error");
  });

  test("notifications use their own namespace, so other socket code isn't affected", async () => {
    server = await startServer();
    const plain = server.socket(undefined, "/");
    await waitFor(() => expect(plain.connected).toBe(true));
  });
});

describe("live delivery", () => {
  test("notify reaches the user's client at once, with the unread count", async () => {
    server = await startServer();
    const client = server.client("token-alice");
    const arrived = vi.fn();
    client.onNotification(arrived);
    await waitFor(() => expect(client.getState().status).toBe("connected"));

    const sent = await server.notifier.notify("alice", { type: "book.available", title: "Your book is ready", data: { bookId: "b1" } });
    await waitFor(() => expect(client.getState().notifications).toEqual([sent]));
    expect(client.getState().unreadCount).toBe(1);
    expect(arrived).toHaveBeenCalledWith(sent);
    expect(sent).toMatchObject({ userId: "alice", type: "book.available", readAt: null, data: { bookId: "b1" } });
  });

  test("every tab and device of the user gets it", async () => {
    server = await startServer();
    const tabs = [server.client("token-alice"), server.client("token-alice"), server.client("token-alice")];
    await waitFor(() => tabs.every((tab) => tab.getState().status === "connected"));
    await server.notifier.notify("alice", { type: "message" });
    await waitFor(() => tabs.every((tab) => tab.getState().notifications.length === 1));
  });

  test("other users don't get it", async () => {
    server = await startServer();
    const alice = server.client("token-alice");
    const bob = server.client("token-bob");
    await waitFor(() => alice.getState().status === "connected" && bob.getState().status === "connected");
    await server.notifier.notify("alice", { type: "message" });
    await waitFor(() => alice.getState().notifications.length === 1);
    await sleep(50);
    expect(bob.getState().notifications).toEqual([]);
    expect(bob.getState().unreadCount).toBe(0);
  });

  test("notifyMany gives each user their own copy", async () => {
    server = await startServer();
    const sent = await server.notifier.notifyMany(["alice", "bob", "alice"], { type: "maintenance" });
    expect(sent.map((n) => n.userId)).toEqual(["alice", "bob"]);
    expect(await server.notifier.unreadCount("alice")).toBe(1);
  });

  test("notifyMany notifies the others when some fail, and says who failed", async () => {
    const store = new MemoryStore();
    server = await startServer({ store });
    const add = store.add.bind(store);
    const insertFailed = new Error("insert failed");
    store.add = async (notification) => {
      if (notification.userId === "bob") throw insertFailed;
      return add(notification);
    };

    const error = await server.notifier.notifyMany(["alice", "bob", "carol"], { type: "maintenance" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotifyManyError);
    expect(error).toBeInstanceOf(AggregateError);
    const failed = error as NotifyManyError;
    expect(failed.message).toMatch(/failed for 1 of 3 users/);
    expect(failed.notifications.map((n) => n.userId)).toEqual(["alice", "carol"]);
    expect(failed.failures).toEqual([{ userId: "bob", error: insertFailed }]);
    expect(failed.errors).toEqual([insertFailed]);
    expect(await server.notifier.unreadCount("alice")).toBe(1);
    expect(await server.notifier.unreadCount("carol")).toBe(1);

    // Retry only the ones that failed.
    store.add = add;
    const retried = await server.notifier.notifyMany(failed.failures.map((f) => f.userId), { type: "maintenance" });
    expect(retried.map((n) => n.userId)).toEqual(["bob"]);
    expect(await server.notifier.unreadCount("alice")).toBe(1);
  });

  test("notifyMany with an invalid user id or input notifies no one", async () => {
    server = await startServer();
    await expect(server.notifier.notifyMany(["alice", ""], { type: "a" })).rejects.toThrow(TypeError);
    await expect(server.notifier.notifyMany(["alice"], { type: "" })).rejects.toThrow(/needs a type/);
    expect(await server.notifier.unreadCount("alice")).toBe(0);
  });
});

describe("offline users", () => {
  test("get notifications sent while they were away, when they connect", async () => {
    server = await startServer();
    const first = await server.notifier.notify("alice", { type: "a" });
    const second = await server.notifier.notify("alice", { type: "b" });
    const client = server.client("token-alice");
    await waitFor(() => expect(client.getState().notifications.map((n) => n.id)).toEqual([second.id, first.id]));
    expect(client.getState().unreadCount).toBe(2);
  });

  test("get what they missed during a disconnect, when they reconnect", async () => {
    server = await startServer();
    const socket = server.socket("token-alice");
    const { NotificationClient } = await import("../src/client/index.js");
    const client = new NotificationClient(socket);
    await waitFor(() => client.getState().status === "connected");
    await server.notifier.notify("alice", { type: "before" });
    await waitFor(() => client.getState().notifications.length === 1);

    socket.disconnect();
    await waitFor(() => expect(client.getState().status).toBe("disconnected"));
    await server.notifier.notify("alice", { type: "while-away" });
    socket.connect();
    await waitFor(() => expect(client.getState().notifications.map((n) => n.type)).toEqual(["while-away", "before"]));
    expect(client.getState().unreadCount).toBe(2);
    client.destroy();
  });

  test("isOnline is true only while the user has a connected socket", async () => {
    server = await startServer();
    expect(await server.notifier.isOnline("alice")).toBe(false);
    const socket = server.socket("token-alice");
    await waitFor(() => socket.connected);
    await waitFor(async () => expect(await server.notifier.isOnline("alice")).toBe(true));
    socket.disconnect();
    await waitFor(async () => (await server.notifier.isOnline("alice")) === false);
  });
});

describe("read state", () => {
  test("marking read in one tab updates every tab", async () => {
    server = await startServer();
    const [tabA, tabB] = [server.client("token-alice"), server.client("token-alice")];
    await waitFor(() => tabA.getState().status === "connected" && tabB.getState().status === "connected");
    const n = await server.notifier.notify("alice", { type: "a" });
    await server.notifier.notify("alice", { type: "b" });
    await waitFor(() => tabB.getState().unreadCount === 2);

    await tabA.markRead(n.id);
    expect(tabA.getState().unreadCount).toBe(1);
    await waitFor(() => expect(tabB.getState().unreadCount).toBe(1));
    expect(tabB.getState().notifications.find((x) => x.id === n.id)?.readAt).not.toBeNull();
    expect(await server.notifier.unreadCount("alice")).toBe(1);
  });

  test("markAllRead includes notifications not loaded yet, and lasts for new connections", async () => {
    server = await startServer();
    for (let i = 0; i < 30; i++) await server.notifier.notify("alice", { type: `n${i}` });
    const tab = server.client("token-alice", { pageSize: 10 });
    await waitFor(() => tab.getState().notifications.length === 10);
    expect(tab.getState().unreadCount).toBe(30);

    await tab.markAllRead();
    expect(tab.getState().unreadCount).toBe(0);
    expect(tab.getState().notifications.every((n) => n.readAt !== null)).toBe(true);

    const later = server.client("token-alice");
    await waitFor(() => later.getState().notifications.length > 0);
    expect(later.getState().unreadCount).toBe(0);
  });

  test("a notify and a markRead('all') at the same moment leave every tab matching the store", async () => {
    // The race: notify saves and counts (1 unread), markRead("all") then marks it read and
    // emits "0 unread", and only then does notify emit its notification as unread.
    class SlowAfterCount extends MemoryStore {
      slowNext = false;
      override async unreadCount(userId: string): Promise<number> {
        const count = await super.unreadCount(userId);
        if (this.slowNext) {
          this.slowNext = false;
          await sleep(50); // counted, but not yet emitted
        }
        return count;
      }
    }
    const store = new SlowAfterCount();
    server = await startServer({ store });
    const tab = server.client("token-alice");
    await waitFor(() => tab.getState().status === "connected");
    await sleep(20); // let the first page load settle

    store.slowNext = true;
    const notifying = server.notifier.notify("alice", { type: "a" });
    const marking = server.notifier.markRead("alice", "all");
    await Promise.all([notifying, marking]);

    expect(await store.unreadCount("alice")).toBe(0);
    await waitFor(() => expect(tab.getState().notifications).toHaveLength(1));
    await sleep(50); // any late event would have arrived by now
    expect(tab.getState().unreadCount).toBe(0);
    expect(tab.getState().notifications[0]?.readAt).not.toBeNull();
  });

  test("one user's failing change doesn't block their next one", async () => {
    const store = new MemoryStore();
    server = await startServer({ store });
    const add = store.add.bind(store);
    store.add = async () => {
      throw new Error("insert failed");
    };
    await expect(server.notifier.notify("alice", { type: "a" })).rejects.toThrow("insert failed");
    store.add = add;
    await server.notifier.notify("alice", { type: "b" });
    expect(await server.notifier.markRead("alice", "all")).toEqual({ unreadCount: 0 });
  });

  test("a notification's createdAt is the time in its id", async () => {
    let now = Date.UTC(2026, 11, 15, 9, 0, 0);
    server = await startServer({ now: () => now++ });
    const n = await server.notifier.notify("alice", { type: "a" });
    expect(n.createdAt).toBe(new Date(Date.UTC(2026, 11, 15, 9, 0, 0)).toISOString());
  });

  test("the server can mark read too, and every tab updates", async () => {
    server = await startServer();
    const tab = server.client("token-alice");
    const n = await server.notifier.notify("alice", { type: "a" });
    await waitFor(() => tab.getState().unreadCount === 1);
    expect(await server.notifier.markRead("alice", [n.id])).toEqual({ unreadCount: 0 });
    await waitFor(() => expect(tab.getState().notifications[0]?.readAt).not.toBeNull());
  });

  test("a user can't mark another user's notifications as read", async () => {
    server = await startServer();
    const n = await server.notifier.notify("alice", { type: "a" });
    const bob = server.socket("token-bob");
    const response = await request<MarkReadResponse>(bob, EVENTS.markRead, { ids: [n.id] });
    expect(response).toEqual({ ok: true, unreadCount: 0 }); // bob's own count
    expect(await server.notifier.unreadCount("alice")).toBe(1);
  });
});

describe("paging", () => {
  test("loadMore pages through older notifications until there are no more", async () => {
    server = await startServer();
    for (let i = 0; i < 45; i++) await server.notifier.notify("alice", { type: `n${i}` });
    const tab = server.client("token-alice", { pageSize: 20 });
    await waitFor(() => tab.getState().notifications.length === 20);
    expect(tab.getState().hasMore).toBe(true);
    expect(tab.getState().notifications[0]?.type).toBe("n44");

    await tab.loadMore();
    await tab.loadMore();
    expect(tab.getState().notifications).toHaveLength(45);
    expect(tab.getState().notifications.at(-1)?.type).toBe("n0");
    expect(tab.getState().hasMore).toBe(false);
    await tab.loadMore(); // nothing more: no request
    expect(tab.getState().notifications).toHaveLength(45);
  });

  test("the server's list API pages the same way, and caps the page size", async () => {
    server = await startServer({ maxPageSize: 5 });
    for (let i = 0; i < 8; i++) await server.notifier.notify("alice", { type: `n${i}` });
    const first = await server.notifier.list("alice", { limit: 100 });
    expect(first.notifications.map((n) => n.type)).toEqual(["n7", "n6", "n5", "n4", "n3"]);
    expect(first.hasMore).toBe(true);
    const rest = await server.notifier.list("alice", { before: first.notifications.at(-1)!.id });
    expect(rest).toMatchObject({ hasMore: false });
    expect(rest.notifications.map((n) => n.type)).toEqual(["n2", "n1", "n0"]);
  });
});

describe("bad requests and failures", () => {
  test("malformed requests from a socket are refused", async () => {
    server = await startServer();
    const socket = server.socket("token-alice");
    const invalid = { ok: false, error: "invalid-request" };
    expect(await request<ListResponse>(socket, EVENTS.list, { limit: "all" })).toEqual(invalid);
    expect(await request<ListResponse>(socket, EVENTS.list, "page 2")).toEqual(invalid);
    expect(await request<MarkReadResponse>(socket, EVENTS.markRead, { ids: "abc" })).toEqual(invalid);
    expect(await request<MarkReadResponse>(socket, EVENTS.markRead, { ids: [1, 2] })).toEqual(invalid);
    expect(await request<MarkReadResponse>(socket, EVENTS.markRead, { ids: Array(501).fill("x") })).toEqual(invalid);
    expect(await request<MarkReadResponse>(socket, EVENTS.markRead, null)).toEqual(invalid);
  });

  test("a list request without options gets the first page", async () => {
    server = await startServer();
    await server.notifier.notify("alice", { type: "a" });
    const socket = server.socket("token-alice");
    expect(await request<ListResponse>(socket, EVENTS.list, undefined)).toMatchObject({ ok: true, unreadCount: 1, hasMore: false });
  });

  test("store errors answer server-error and are reported to onError", async () => {
    const onError = vi.fn();
    const broken: NotificationStore = Object.assign(new MemoryStore(), {
      list: async () => {
        throw new Error("database down");
      },
    });
    server = await startServer({ store: broken, onError });
    const socket = server.socket("token-alice");
    expect(await request<ListResponse>(socket, EVENTS.list, {})).toEqual({ ok: false, error: "server-error" });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "database down" }));
  });

  test("deleteAll removes a user's notifications", async () => {
    server = await startServer();
    await server.notifier.notify("alice", { type: "a" });
    await server.notifier.deleteAll("alice");
    expect(await server.notifier.list("alice")).toEqual({ notifications: [], hasMore: false });
  });

  test("deleteAll empties every open tab of the user, and only theirs", async () => {
    server = await startServer();
    const tabs = [server.client("token-alice"), server.client("token-alice")];
    const bob = server.client("token-bob");
    await waitFor(() => [...tabs, bob].every((tab) => tab.getState().status === "connected"));
    await server.notifier.notify("alice", { type: "a" });
    await server.notifier.notify("bob", { type: "b" });
    await waitFor(() => tabs.every((tab) => tab.getState().unreadCount === 1) && bob.getState().unreadCount === 1);

    await server.notifier.deleteAll("alice");
    for (const tab of tabs) {
      await waitFor(() => expect(tab.getState()).toMatchObject({ notifications: [], unreadCount: 0, hasMore: false }));
    }
    await sleep(50);
    expect(bob.getState().notifications).toHaveLength(1);
    expect(bob.getState().unreadCount).toBe(1);
  });

  test("a notify right after deleteAll isn't wiped out by the deletion", async () => {
    server = await startServer();
    const tab = server.client("token-alice");
    await waitFor(() => tab.getState().status === "connected");
    await server.notifier.notify("alice", { type: "old" });
    await waitFor(() => tab.getState().notifications.length === 1);

    const deleting = server.notifier.deleteAll("alice");
    const notifying = server.notifier.notify("alice", { type: "new" });
    await Promise.all([deleting, notifying]);
    await waitFor(() => expect(tab.getState().notifications.map((n) => n.type)).toEqual(["new"]));
    await sleep(50); // any late event would have arrived by now
    expect(tab.getState().notifications.map((n) => n.type)).toEqual(["new"]);
    expect(tab.getState().unreadCount).toBe(1);
  });

  test("required options and arguments", async () => {
    server = await startServer();
    const { io } = server;
    const store = new MemoryStore();
    const authenticate = () => "u";
    expect(() => new Notifier({ store, authenticate } as never)).toThrow(/io is required/);
    expect(() => new Notifier({ io, authenticate } as never)).toThrow(/store is required/);
    expect(() => new Notifier({ io, store } as never)).toThrow(/authenticate is required/);
    await expect(server.notifier.notify("", { type: "a" })).rejects.toThrow(/userId must be a non-empty string/);
    await expect(server.notifier.notify("alice", { type: "" })).rejects.toThrow(/needs a type/);
  });
});
