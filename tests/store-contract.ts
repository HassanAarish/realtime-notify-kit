import { describe, expect, test } from "vitest";
import { createIdGenerator, type Notification, type NotificationStore } from "../src/index.js";

let counter = 0;
/** A user id no other test uses, so tests can share a database. */
export const uniqueUser = (): string => `user-${Date.now()}-${++counter}`;

/** A notification created `secondsAgo` seconds before a fixed moment. */
export function sample(userId: string, secondsAgo: number, changes: Partial<Notification> = {}): Notification {
  const at = Date.UTC(2026, 11, 9, 12, 0, 0) - secondsAgo * 1000;
  return {
    id: createIdGenerator()(at), // a fresh generator, so the id matches this exact time
    userId,
    type: "book.available",
    title: "Your book is ready",
    data: { bookId: "b1", tags: ["fiction"] },
    createdAt: new Date(at).toISOString(),
    readAt: null,
    ...changes,
  };
}

/** What every store must do. Run against each store, and against real databases in the integration tests. */
export function storeContract(name: string, makeStore: () => NotificationStore | Promise<NotificationStore>): void {
  describe(`${name} (store contract)`, () => {
    test("lists newest first, with every field kept", async () => {
      const store = await makeStore();
      const user = uniqueUser();
      const [old, mid, recent] = [sample(user, 30), sample(user, 20, { body: "Pick it up today" }), sample(user, 10)];
      for (const n of [mid, recent, old]) await store.add(n);
      expect(await store.list(user, { limit: 10 })).toEqual([recent, mid, old]);
    });

    test("limit and before page through older notifications", async () => {
      const store = await makeStore();
      const user = uniqueUser();
      const all = Array.from({ length: 5 }, (_, i) => sample(user, 50 - i * 10)); // oldest first
      for (const n of all) await store.add(n);
      const first = await store.list(user, { limit: 2 });
      expect(first.map((n) => n.id)).toEqual([all[4]!.id, all[3]!.id]);
      const second = await store.list(user, { limit: 2, before: first[1]!.id });
      expect(second.map((n) => n.id)).toEqual([all[2]!.id, all[1]!.id]);
    });

    test("markRead marks only the given unread ids, or all, and counts unread", async () => {
      const store = await makeStore();
      const user = uniqueUser();
      const [a, b, c] = [sample(user, 30), sample(user, 20), sample(user, 10)];
      for (const n of [a, b, c]) await store.add(n);
      expect(await store.unreadCount(user)).toBe(3);

      await store.markRead(user, [a.id, "unknown-id"], "2026-12-09T12:01:00.000Z");
      expect(await store.unreadCount(user)).toBe(2);
      const afterOne = await store.list(user, { limit: 10 });
      expect(afterOne.find((n) => n.id === a.id)?.readAt).toBe("2026-12-09T12:01:00.000Z");

      await store.markRead(user, "all", "2026-12-09T12:02:00.000Z");
      expect(await store.unreadCount(user)).toBe(0);
      const afterAll = await store.list(user, { limit: 10 });
      // Already-read notifications keep their first readAt
      expect(afterAll.find((n) => n.id === a.id)?.readAt).toBe("2026-12-09T12:01:00.000Z");
      expect(afterAll.find((n) => n.id === c.id)?.readAt).toBe("2026-12-09T12:02:00.000Z");
    });

    test("unreadOnly lists only unread notifications", async () => {
      const store = await makeStore();
      const user = uniqueUser();
      const [a, b] = [sample(user, 20), sample(user, 10)];
      await store.add(a);
      await store.add(b);
      await store.markRead(user, [b.id], "2026-12-09T12:01:00.000Z");
      expect((await store.list(user, { limit: 10, unreadOnly: true })).map((n) => n.id)).toEqual([a.id]);
    });

    test("users never see or change each other's notifications", async () => {
      const store = await makeStore();
      const [alice, bob] = [uniqueUser(), uniqueUser()];
      const forAlice = sample(alice, 10);
      await store.add(forAlice);
      await store.add(sample(bob, 5));

      expect((await store.list(bob, { limit: 10 })).map((n) => n.userId)).toEqual([bob]);
      await store.markRead(bob, [forAlice.id], "2026-12-09T12:01:00.000Z");
      await store.markRead(bob, "all", "2026-12-09T12:01:00.000Z");
      expect(await store.unreadCount(alice)).toBe(1);
      await store.deleteAll(bob);
      expect(await store.list(alice, { limit: 10 })).toHaveLength(1);
    });

    test("deleteAll removes all of a user's notifications", async () => {
      const store = await makeStore();
      const user = uniqueUser();
      await store.add(sample(user, 10));
      await store.deleteAll(user);
      expect(await store.list(user, { limit: 10 })).toEqual([]);
      expect(await store.unreadCount(user)).toBe(0);
    });

    test("an unknown user has nothing", async () => {
      const store = await makeStore();
      expect(await store.list(uniqueUser(), { limit: 10 })).toEqual([]);
      expect(await store.unreadCount(uniqueUser())).toBe(0);
    });
  });
}
