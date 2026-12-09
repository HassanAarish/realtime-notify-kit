import type { Namespace, Server, Socket } from "socket.io";
import type { NotificationStore } from "../stores/store.js";
import {
  EVENTS,
  type ListOptions,
  type ListResponse,
  type MarkReadResponse,
  type Notification,
  type NotificationEvent,
  type NotificationInput,
  type NotificationPage,
  type ReadEvent,
} from "../types.js";
import { createIdGenerator } from "./ids.js";

export interface NotifierOptions {
  /** Your Socket.IO server. For several servers, give it the Redis adapter (see the README). */
  io: Server;
  /** Where notifications are kept: `MongoStore`, your own, or `MemoryStore` for tests. */
  store: NotificationStore;
  /**
   * Works out which user a connecting socket belongs to, for example by verifying the JWT
   * in `socket.handshake.auth.token`. Return the user id, or `null` to refuse the connection.
   * Throwing refuses it too.
   */
  authenticate: (socket: Socket) => string | null | undefined | Promise<string | null | undefined>;
  /** The Socket.IO namespace notifications use, so they don't mix with your other events. Default: "/notifications". */
  namespace?: string;
  /** Largest page a client can ask for. Default: 100. */
  maxPageSize?: number;
  /** Called when handling a socket request fails, e.g. the store is unreachable. */
  onError?: (error: unknown) => void;
  /** Current time in milliseconds, for tests. Default: `Date.now`. */
  now?: () => number;
}

const DEFAULT_PAGE_SIZE = 20;
const MAX_IDS_PER_REQUEST = 500;

/** The room every socket of a user joins, so one emit reaches all their tabs and devices. */
const roomFor = (userId: string): string => `user:${userId}`;

/**
 * Sends notifications to users in real time, and keeps them so users who were offline get
 * them later.
 *
 * ```ts
 * const notifier = new Notifier({
 *   io,
 *   store: new MongoStore(db.collection("notifications")),
 *   authenticate: (socket) => verifyToken(socket.handshake.auth.token)?.userId ?? null,
 * });
 *
 * await notifier.notify(userId, { type: "book.available", title: "Your book is ready" });
 * ```
 */
export class Notifier {
  readonly #namespace: Namespace;
  readonly #store: NotificationStore;
  readonly #maxPageSize: number;
  readonly #onError: (error: unknown) => void;
  readonly #now: () => number;
  readonly #newId: (now: number) => string = createIdGenerator();

  constructor(options: NotifierOptions) {
    if (!options?.io) throw new TypeError("realtime-notify-kit: io is required: your Socket.IO Server.");
    if (!options.store) throw new TypeError("realtime-notify-kit: store is required: MongoStore, your own, or MemoryStore.");
    if (typeof options.authenticate !== "function") {
      throw new TypeError("realtime-notify-kit: authenticate is required: a function returning the socket's user id.");
    }
    this.#store = options.store;
    this.#maxPageSize = options.maxPageSize ?? 100;
    this.#onError = options.onError ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#namespace = options.io.of(options.namespace ?? "/notifications");

    const authenticate = options.authenticate;
    this.#namespace.use(async (socket, next) => {
      try {
        const userId = await authenticate(socket);
        if (typeof userId === "string" && userId !== "") {
          socket.data.userId = userId;
          return next();
        }
      } catch {
        // Treated like an unknown user: refuse without revealing why.
      }
      next(new Error("unauthorized"));
    });

    this.#namespace.on("connection", (socket) => this.#onConnection(socket));
  }

  /**
   * Saves a notification and sends it to every connected tab and device of the user.
   * Users who are offline get it when they next connect.
   */
  async notify<Data = unknown>(userId: string, input: NotificationInput<Data>): Promise<Notification<Data>> {
    checkUserId(userId);
    if (!input || typeof input.type !== "string" || input.type === "") {
      throw new TypeError('realtime-notify-kit: a notification needs a type, e.g. { type: "order.shipped" }.');
    }
    const notification: Notification<Data> = {
      id: this.#newId(this.#now()),
      userId,
      type: input.type,
      ...(input.title !== undefined && { title: input.title }),
      ...(input.body !== undefined && { body: input.body }),
      ...(input.data !== undefined && { data: input.data }),
      createdAt: new Date(this.#now()).toISOString(),
      readAt: null,
    };
    // Saved first, so a reconnecting client can never miss it.
    await this.#store.add(notification);
    const event: NotificationEvent<Data> = { notification, unreadCount: await this.#store.unreadCount(userId) };
    this.#namespace.to(roomFor(userId)).emit(EVENTS.notification, event);
    return notification;
  }

  /** Sends the same notification to several users. Each gets their own copy. */
  async notifyMany<Data = unknown>(userIds: readonly string[], input: NotificationInput<Data>): Promise<Notification<Data>[]> {
    return Promise.all([...new Set(userIds)].map((userId) => this.notify(userId, input)));
  }

  /** A page of the user's notifications, newest first. */
  async list<Data = unknown>(userId: string, options: ListOptions = {}): Promise<NotificationPage<Data>> {
    checkUserId(userId);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? DEFAULT_PAGE_SIZE), 1), this.#maxPageSize);
    const found = await this.#store.list(userId, {
      limit: limit + 1, // one extra, to know whether there's another page
      ...(options.before !== undefined && { before: options.before }),
      ...(options.unreadOnly && { unreadOnly: true }),
    });
    return { notifications: found.slice(0, limit) as Notification<Data>[], hasMore: found.length > limit };
  }

  /** How many of the user's notifications are unread. */
  async unreadCount(userId: string): Promise<number> {
    checkUserId(userId);
    return this.#store.unreadCount(userId);
  }

  /**
   * Marks notifications as read, and tells all the user's tabs and devices, so their
   * badges update everywhere.
   */
  async markRead(userId: string, ids: readonly string[] | "all"): Promise<{ unreadCount: number }> {
    checkUserId(userId);
    const readAt = new Date(this.#now()).toISOString();
    await this.#store.markRead(userId, ids, readAt);
    const unreadCount = await this.#store.unreadCount(userId);
    const event: ReadEvent = { ids: ids === "all" ? "all" : [...ids], readAt, unreadCount };
    this.#namespace.to(roomFor(userId)).emit(EVENTS.read, event);
    return { unreadCount };
  }

  /** Deletes all of a user's notifications, for example when their account is deleted. */
  async deleteAll(userId: string): Promise<void> {
    checkUserId(userId);
    await this.#store.deleteAll(userId);
  }

  /** Whether the user has at least one connected tab or device, on any server. */
  async isOnline(userId: string): Promise<boolean> {
    checkUserId(userId);
    return (await this.#namespace.in(roomFor(userId)).fetchSockets()).length > 0;
  }

  #onConnection(socket: Socket): void {
    const userId = socket.data.userId as string;
    void socket.join(roomFor(userId));

    socket.on(EVENTS.list, async (request: unknown, ack: unknown) => {
      if (typeof ack !== "function") return;
      const reply = ack as (response: ListResponse) => void;
      const options = parseListRequest(request);
      if (!options) return reply({ ok: false, error: "invalid-request" });
      try {
        const [page, unreadCount] = await Promise.all([this.list(userId, options), this.#store.unreadCount(userId)]);
        reply({ ok: true, ...page, unreadCount });
      } catch (error) {
        this.#onError(error);
        reply({ ok: false, error: "server-error" });
      }
    });

    socket.on(EVENTS.markRead, async (request: unknown, ack: unknown) => {
      const reply = typeof ack === "function" ? (ack as (response: MarkReadResponse) => void) : () => {};
      const ids = parseMarkReadRequest(request);
      if (!ids) return reply({ ok: false, error: "invalid-request" });
      try {
        reply({ ok: true, ...(await this.markRead(userId, ids)) });
      } catch (error) {
        this.#onError(error);
        reply({ ok: false, error: "server-error" });
      }
    });
  }
}

/** Checks a list request from a browser. Returns the options, or `null` if it's malformed. */
function parseListRequest(request: unknown): ListOptions | null {
  if (request === undefined || request === null) return {};
  if (typeof request !== "object") return null;
  const { limit, before, unreadOnly } = request as Record<string, unknown>;
  if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit))) return null;
  if (before !== undefined && typeof before !== "string") return null;
  if (unreadOnly !== undefined && typeof unreadOnly !== "boolean") return null;
  return {
    ...(limit !== undefined && { limit }),
    ...(before !== undefined && { before }),
    ...(unreadOnly && { unreadOnly }),
  };
}

/** Checks a mark-read request from a browser. Returns the ids or "all", or `null` if it's malformed. */
function parseMarkReadRequest(request: unknown): string[] | "all" | null {
  if (!request || typeof request !== "object") return null;
  const { ids, all } = request as Record<string, unknown>;
  if (all === true) return "all";
  if (!Array.isArray(ids) || ids.length > MAX_IDS_PER_REQUEST) return null;
  if (!ids.every((id): id is string => typeof id === "string" && id !== "")) return null;
  return ids;
}

function checkUserId(userId: string): void {
  if (typeof userId !== "string" || userId === "") {
    throw new TypeError("realtime-notify-kit: userId must be a non-empty string, e.g. String(user._id).");
  }
}
