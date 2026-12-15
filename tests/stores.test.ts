import { describe, expect, test } from "vitest";
import { MemoryStore, MongoStore, createIdGenerator, newNotificationId } from "../src/index.js";
import { sample, storeContract } from "./store-contract.js";

storeContract("MemoryStore", () => new MemoryStore());

describe("notification ids", () => {
  test("sort by creation time as plain strings", () => {
    const generate = createIdGenerator();
    const ids = [3, 1_000, 1_700_000_000_000, 1_700_000_000_001, 4_102_444_800_000].map((ms) => generate(ms));
    expect([...ids].sort()).toEqual(ids);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{28}$/);
  });

  test("are unique, and still increase, within the same millisecond", () => {
    const generate = createIdGenerator();
    const ids = Array.from({ length: 1000 }, () => generate(1_800_000_000_000));
    expect(new Set(ids).size).toBe(1000);
    expect([...ids].sort()).toEqual(ids);
  });

  test("keep increasing if the clock moves backwards", () => {
    const generate = createIdGenerator();
    const later = generate(1_900_000_000_000);
    const earlierClock = generate(1_899_999_999_000);
    expect(earlierClock > later).toBe(true);
  });

  test("each generator keeps its own order, so a fake clock can't affect real ids", () => {
    createIdGenerator()(4_102_444_800_000); // a far-future time, e.g. from a test clock
    const real = newNotificationId();
    expect(parseInt(real.slice(0, 12), 16)).toBeLessThan(Date.now() + 1000);
    expect(newNotificationId() > real).toBe(true);
  });
});

describe("store details", () => {
  test("MemoryStore returns copies", async () => {
    const store = new MemoryStore();
    const n = sample("u", 1);
    await store.add(n);
    (await store.list("u", { limit: 1 }))[0]!.title = "changed";
    expect((await store.list("u", { limit: 1 }))[0]!.title).toBe("Your book is ready");
  });

  test("MongoStore needs a collection", () => {
    expect(() => new MongoStore(undefined as never)).toThrow(/needs a collection/);
  });

  test("MongoStore.ensureIndexes creates the query indexes, and a TTL index when asked", async () => {
    const created: unknown[][] = [];
    const collection = { createIndex: async (...args: unknown[]) => void created.push(args) } as never;
    await new MongoStore(collection).ensureIndexes();
    expect(created).toEqual([[{ userId: 1, _id: -1 }], [{ userId: 1, readAt: 1 }]]);
    await new MongoStore(collection).ensureIndexes({ expireAfterDays: 90 });
    expect(created.at(-1)).toEqual([{ createdAt: 1 }, { expireAfterSeconds: 7_776_000 }]);
  });

  /** A collection whose createdAt index already exists with a 90-day expiry. */
  function collectionWithTtl(withDropIndex: boolean) {
    const calls: string[] = [];
    let ttlSeconds: number | null = 7_776_000;
    const collection = {
      createIndex: async (spec: Record<string, number>, options?: { expireAfterSeconds?: number }) => {
        if (!("createdAt" in spec)) return;
        if (ttlSeconds !== null && ttlSeconds !== options?.expireAfterSeconds) {
          throw Object.assign(new Error("An equivalent index already exists with a different name or options"), { code: 85 });
        }
        ttlSeconds = options?.expireAfterSeconds ?? null;
        calls.push(`create ${ttlSeconds}`);
      },
      ...(withDropIndex && {
        dropIndex: async (name: string) => {
          calls.push(`drop ${name}`);
          ttlSeconds = null;
        },
      }),
    };
    return { calls, collection: collection as never, ttl: () => ttlSeconds };
  }

  test("MongoStore.ensureIndexes replaces the TTL index when expireAfterDays changes", async () => {
    const { calls, collection, ttl } = collectionWithTtl(true);
    await new MongoStore(collection).ensureIndexes({ expireAfterDays: 30 });
    expect(calls).toEqual(["drop createdAt_1", "create 2592000"]);
    expect(ttl()).toBe(2_592_000);
  });

  test("MongoStore.ensureIndexes explains a TTL conflict when the collection can't drop indexes", async () => {
    const { collection } = collectionWithTtl(false);
    await expect(new MongoStore(collection).ensureIndexes({ expireAfterDays: 30 })).rejects.toThrow(
      /already exists with a different expiry/,
    );
  });

  test("MongoStore.ensureIndexes refuses an expireAfterDays that isn't a positive number", async () => {
    const collection = { createIndex: async () => {} } as never;
    for (const expireAfterDays of [0, -1, Number.NaN, Infinity]) {
      await expect(new MongoStore(collection).ensureIndexes({ expireAfterDays })).rejects.toThrow(/greater than 0/);
    }
  });
});
