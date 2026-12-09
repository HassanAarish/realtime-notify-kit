import type { Notification } from "../types.js";
import type { NotificationStore, StoreListOptions } from "./store.js";

/**
 * Keeps notifications in memory. For tests and trying things out: everything is lost when
 * the process stops, and it isn't shared between servers.
 */
export class MemoryStore implements NotificationStore {
  readonly #byUser = new Map<string, Notification[]>();

  async add(notification: Notification): Promise<void> {
    const list = this.#byUser.get(notification.userId) ?? [];
    list.push(structuredClone(notification));
    list.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)); // newest first
    this.#byUser.set(notification.userId, list);
  }

  async list(userId: string, { limit, before, unreadOnly }: StoreListOptions): Promise<Notification[]> {
    return (this.#byUser.get(userId) ?? [])
      .filter((n) => (before === undefined || n.id < before) && (!unreadOnly || n.readAt === null))
      .slice(0, limit)
      .map((n) => structuredClone(n));
  }

  async markRead(userId: string, ids: readonly string[] | "all", readAt: string): Promise<void> {
    const wanted = ids === "all" ? null : new Set(ids);
    for (const n of this.#byUser.get(userId) ?? []) {
      if (n.readAt === null && (wanted === null || wanted.has(n.id))) n.readAt = readAt;
    }
  }

  async unreadCount(userId: string): Promise<number> {
    return (this.#byUser.get(userId) ?? []).filter((n) => n.readAt === null).length;
  }

  async deleteAll(userId: string): Promise<void> {
    this.#byUser.delete(userId);
  }
}
