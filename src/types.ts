/**
 * Types shared by the server, the browser client and the React hook. This file has no
 * imports, so the browser entry points never pull in server code.
 */

/** A notification as it's stored and sent to the browser. Times are ISO 8601 strings. */
export interface Notification<Data = unknown> {
  /** Unique, and sorts by creation time: newer ids are greater. */
  id: string;
  userId: string;
  /** What happened, for your own code to switch on, e.g. "book.available" or "order.shipped". */
  type: string;
  title?: string;
  body?: string;
  /** Anything else your UI needs, e.g. `{ bookId: "…" }`. Must be JSON-serializable. */
  data?: Data;
  /** When it was created, e.g. "2026-12-09T10:00:00.000Z". */
  createdAt: string;
  /** When the user read it, or `null` while unread. */
  readAt: string | null;
}

/** What you pass to `notify`. The id, user, time and read state are filled in. */
export interface NotificationInput<Data = unknown> {
  type: string;
  title?: string;
  body?: string;
  data?: Data;
}

/** Options for listing a user's notifications, newest first. */
export interface ListOptions {
  /** How many to return. Default: 20. */
  limit?: number;
  /** Only notifications older than this id, for the next page. */
  before?: string;
  /** Only unread notifications. */
  unreadOnly?: boolean;
}

/** One page of notifications, newest first. */
export interface NotificationPage<Data = unknown> {
  notifications: Notification<Data>[];
  /** Whether there are older notifications to load. */
  hasMore: boolean;
}

/** Socket event names. Exported so other clients, such as a mobile app, can speak the protocol. */
export const EVENTS = {
  /** Server → client: a new notification, with `{ notification, unreadCount }`. */
  notification: "notification",
  /** Server → client: notifications were read (in this or another tab), with `{ ids, readAt, unreadCount }`. */
  read: "notifications:read",
  /** Server → client: notifications were deleted, with `{ ids, unreadCount }`. */
  deleted: "notifications:deleted",
  /** Client → server, with an acknowledgement: list a page of notifications. */
  list: "notifications:list",
  /** Client → server, with an acknowledgement: mark notifications as read. */
  markRead: "notifications:mark-read",
} as const;

/** The payload of the `notification` event. */
export interface NotificationEvent<Data = unknown> {
  notification: Notification<Data>;
  unreadCount: number;
}

/** The payload of the `notifications:read` event. `"all"` means every notification of the user. */
export interface ReadEvent {
  ids: string[] | "all";
  readAt: string;
  unreadCount: number;
}

/** The payload of the `notifications:deleted` event. `"all"`: every notification of the user was deleted. */
export interface DeletedEvent {
  ids: "all";
  unreadCount: number;
}

/** What the client sends with `notifications:list`. */
export type ListRequest = ListOptions;

/** What the server answers to `notifications:list`. */
export type ListResponse<Data = unknown> =
  | ({ ok: true; unreadCount: number } & NotificationPage<Data>)
  | { ok: false; error: string };

/** What the client sends with `notifications:mark-read`: some ids, or all. */
export type MarkReadRequest = { ids: string[] } | { all: true };

/** What the server answers to `notifications:mark-read`. */
export type MarkReadResponse = { ok: true; unreadCount: number } | { ok: false; error: string };
