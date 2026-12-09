import type { Notification } from "../types.js";

/** Options the Notifier passes to `NotificationStore.list`. */
export interface StoreListOptions {
  limit: number;
  before?: string;
  unreadOnly?: boolean;
}

/**
 * Where notifications are kept, so users get the ones they missed while offline.
 * Implement it to use any database. Every method only touches the given user's notifications.
 */
export interface NotificationStore {
  /** Saves a new notification. */
  add(notification: Notification): Promise<void>;
  /**
   * The user's notifications, newest first (highest id first), at most `limit`. With `before`,
   * only ids lower than it; with `unreadOnly`, only those with `readAt: null`.
   */
  list(userId: string, options: StoreListOptions): Promise<Notification[]>;
  /** Sets `readAt` on the user's unread notifications with these ids, or on all of them. */
  markRead(userId: string, ids: readonly string[] | "all", readAt: string): Promise<void>;
  /** How many of the user's notifications are unread. */
  unreadCount(userId: string): Promise<number>;
  /** Deletes all of the user's notifications, for example when their account is deleted. */
  deleteAll(userId: string): Promise<void>;
}
