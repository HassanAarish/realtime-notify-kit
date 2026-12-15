/**
 * Runs against real databases. Set MONGO_URL and/or REDIS_URL (CI starts both):
 *   MONGO_URL=mongodb://127.0.0.1:27017 REDIS_URL=redis://127.0.0.1:6379/0 npm run test:integration
 * Without them, these tests are skipped.
 */
import { createAdapter } from "@socket.io/redis-adapter";
import { MongoClient } from "mongodb";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MemoryStore, MongoStore } from "../src/index.js";
import { startServer, waitFor } from "./helpers.js";
import { storeContract, uniqueUser } from "./store-contract.js";

const { MONGO_URL, REDIS_URL } = process.env;

describe.skipIf(!MONGO_URL)("MongoDB", () => {
  let client: MongoClient;
  const collection = () => client.db("realtime_notify_kit_test").collection("notifications");

  beforeAll(async () => {
    client = await MongoClient.connect(MONGO_URL!);
    await new MongoStore(collection()).ensureIndexes({ expireAfterDays: 30 });
  });
  afterAll(async () => {
    await client?.db("realtime_notify_kit_test").dropDatabase();
    await client?.close();
  });

  storeContract("MongoStore (real MongoDB)", () => new MongoStore(collection()));

  test("ensureIndexes creates the query and TTL indexes", async () => {
    const indexes = await collection().indexes();
    expect(indexes.map((index) => index.key)).toEqual(
      expect.arrayContaining([{ userId: 1, _id: -1 }, { userId: 1, readAt: 1 }, { createdAt: 1 }]),
    );
    expect(indexes.find((index) => "createdAt" in index.key)?.expireAfterSeconds).toBe(30 * 24 * 60 * 60);
  });

  test("ensureIndexes with a new expireAfterDays replaces the TTL index instead of failing", async () => {
    const separate = client.db("realtime_notify_kit_test").collection("notifications_ttl");
    await new MongoStore(separate).ensureIndexes({ expireAfterDays: 90 });
    await new MongoStore(separate).ensureIndexes({ expireAfterDays: 7 });
    await new MongoStore(separate).ensureIndexes({ expireAfterDays: 7 }); // and the same again is fine
    const ttl = (await separate.indexes()).filter((index) => "createdAt" in index.key);
    expect(ttl).toHaveLength(1);
    expect(ttl[0]?.expireAfterSeconds).toBe(7 * 24 * 60 * 60);
  });

  test("end to end: offline delivery and paging through MongoStore", async () => {
    const server = await startServer({ store: new MongoStore(collection()) });
    try {
      for (let i = 0; i < 25; i++) await server.notifier.notify("alice", { type: `n${i}`, data: { i } });
      const tab = server.client("token-alice", { pageSize: 10 });
      await waitFor(() => tab.getState().notifications.length === 10);
      await tab.loadMore();
      await tab.loadMore();
      expect(tab.getState().notifications.map((n) => n.type)).toEqual(Array.from({ length: 25 }, (_, i) => `n${24 - i}`));
      await tab.markAllRead();
      expect(await server.notifier.unreadCount("alice")).toBe(0);
    } finally {
      await server.notifier.deleteAll("alice");
      await server.close();
    }
  });
});

describe.skipIf(!REDIS_URL)("several servers through the Redis adapter", () => {
  const redisClients: { quit(): Promise<unknown> }[] = [];
  let servers: Awaited<ReturnType<typeof startServer>>[] = [];

  /** Two Socket.IO servers that share notifications through Redis, and one shared store. */
  beforeAll(async () => {
    const store = new MemoryStore(); // in production: MongoStore, shared by every server
    const key = `realtime-notify-kit-test-${uniqueUser()}`; // the same for every server: that's what connects them
    for (let i = 0; i < 2; i++) {
      const server = await startServer({ store });
      const pub = createClient({ url: REDIS_URL });
      const sub = pub.duplicate();
      await Promise.all([pub.connect(), sub.connect()]);
      redisClients.push(pub, sub);
      server.io.adapter(createAdapter(pub, sub, { key }));
      servers.push(server);
    }
  });
  afterAll(async () => {
    for (const server of servers) await server.close();
    for (const client of redisClients) await client.quit();
    servers = [];
  });

  test("a notification sent from server A reaches the user's tabs on server B", async () => {
    const [a, b] = servers as [(typeof servers)[0], (typeof servers)[0]];
    const tabOnB = b.client("token-alice");
    await waitFor(() => tabOnB.getState().status === "connected");

    const sent = await a.notifier.notify("alice", { type: "cross-server" });
    await waitFor(() => expect(tabOnB.getState().notifications.map((n) => n.id)).toContain(sent.id));
  });

  test("isOnline on server A sees a user connected to server B", async () => {
    const [a, b] = servers as [(typeof servers)[0], (typeof servers)[0]];
    const socket = b.socket("token-bob");
    await waitFor(() => socket.connected);
    await waitFor(async () => expect(await a.notifier.isOnline("bob")).toBe(true));
    socket.disconnect();
    await waitFor(async () => (await a.notifier.isOnline("bob")) === false);
  });

  test("marking read on server A updates the user's tabs on server B", async () => {
    const [a, b] = servers as [(typeof servers)[0], (typeof servers)[0]];
    const tabOnA = a.client("token-alice");
    const tabOnB = b.client("token-alice");
    await waitFor(() => tabOnA.getState().status === "connected" && tabOnB.getState().status === "connected");
    await a.notifier.notify("alice", { type: "to-read" });
    await waitFor(() => tabOnB.getState().unreadCount > 0);

    await tabOnA.markAllRead();
    await waitFor(() => expect(tabOnB.getState().unreadCount).toBe(0));
  });
});
