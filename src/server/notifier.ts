import type { Namespace, Server, Socket } from "socket.io";
import type { NotificationStore } from "../stores/store.js";
import {
  EVENTS,
  type DeletedEvent,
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
   * in `socket.handshake.auth.token`. Return the user id, or `null` to refuse the connection
   * (the client shows "unauthorized"). Throwing refuses it as "unauthorized" too, so a
   * `jwt.verify()` that throws for an expired token works as expected; the error goes to `onError`.
   *
   * When checking fails for a moment, for example because your database is down, throw an
   * `AuthUnavailableError` instead: the connection is refused with "server-error", and
   * `NotificationClient` tries again later rather than asking the user to sign in.
   */
  authenticate: (socket: Socket) => string | null | undefined | Promise<string | null | undefined>;
  /** The Socket.IO namespace notifications use, so they don't mix with your other events. Default: "/notifications". */
  namespace?: string;
  /** Largest page a client can ask for. Default: 100. */
  maxPageSize?: number;
  /** Called when handling a socket request or checking a connecting user fails, e.g. the store is unreachable. */
  onError?: (error: unknown) => void;
  /** Current time in milliseconds, for tests. Default: `Date.now`. */
  now?: () => number;
}

/**
 * Throw this from `authenticate` when the user can't be checked right now (for example, your
 * database is down). The connection is refused with "server-error" instead of "unauthorized",
 * so `NotificationClient` reconnects later instead of asking the user to sign in again.
 *
 * ```ts
 * authenticate: async (socket) => {
 *   try {
 *     return (await sessions.find(socket.handshake.auth.token))?.userId ?? null;
 *   } catch (error) {
 *     throw new AuthUnavailableError("session store unreachable", { cause: error });
 *   }
 * }
 * ```
 */
export class AuthUnavailableError extends Error {
  constructor(message = "authentication is unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AuthUnavailableError";
  }
}

/** A user `notifyMany` couldn't notify, and why. */
export interface NotifyManyFailure {
  userId: string;
  error: unknown;
}

/**
 * Thrown by `notifyMany` when some users couldn't be notified. The others were notified as
 * usual: `notifications` has their copies, and `failures` says who failed and why, so you
 * can retry just those users. `errors` (from `AggregateError`) has the same errors.
 *
 * ```ts
 * try {
 *   await notifier.notifyMany(userIds, input);
 * } catch (error) {
 *   if (!(error instanceof NotifyManyError)) throw error;
 *   await notifier.notifyMany(error.failures.map((f) => f.userId), input); // retry the rest
 * }
 * ```
 */
export class NotifyManyError<Data = unknown> extends AggregateError {
  /** The notifications that were saved and sent, one per user who got one. */
  readonly notifications: Notification<Data>[];
  /** The users who didn't get one, each with the error. */
  readonly failures: NotifyManyFailure[];

  constructor(notifications: Notification<Data>[], failures: NotifyManyFailure[]) {
    const total = notifications.length + failures.length;
    super(
      failures.map((f) => f.error),
      `realtime-notify-kit: notifyMany failed for ${failures.length} of ${total} users.`,
    );
    this.name = "NotifyManyError";
    this.notifications = notifications;
    this.failures = failures;
  }
}

/** By name too, so it works when two copies of this package are installed. */
const isAuthUnavailable = (error: unknown): boolean =>
  error instanceof AuthUnavailableError || (error instanceof Error && error.name === "AuthUnavailableError");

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
  /** The last queued change per user, see #forUser. */
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: NotifierOptions) {
    if (!options?.io) throw new TypeError("realtime-notify-kit: io is required: your Socket.IO Server.");
    if (!options.store) throw new TypeError("realtime-notify-kit: store is required: MongoStore, your own, or MemoryStore.");
    if (typeof options.authenticate !== "function") {
      throw new TypeError("realtime-notify-kit: authenticate is required: a function returning the socket's user id.");
    }
    this.#store = options.store;
    this.#maxPageSize = options.maxPageSize ?? 100;
    const onError = options.onError;
    this.#onError = (error) => {
      try {
        onError?.(error);
      } catch {
        // A failing error handler must not break the request that is being answered.
      }
    };
    this.#now = options.now ?? Date.now;
    this.#namespace = options.io.of(options.namespace ?? "/notifications");

    const authenticate = options.authenticate;
    this.#namespace.use(async (socket, next) => {
      let userId: string | null | undefined;
      try {
        userId = await authenticate(socket);
      } catch (error) {
        // Reported here; the client only learns whether to sign in again or to retry.
        this.#onError(error);
        return next(new Error(isAuthUnavailable(error) ? "server-error" : "unauthorized"));
      }
      if (typeof userId === "string" && userId !== "") {
        socket.data.userId = userId;
        return next();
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
    checkInput(input);
    const now = this.#now(); // one reading, so the id and createdAt agree
    const notification: Notification<Data> = {
      id: this.#newId(now),
      userId,
      type: input.type,
      ...(input.title !== undefined && { title: input.title }),
      ...(input.body !== undefined && { body: input.body }),
      ...(input.data !== undefined && { data: input.data }),
      createdAt: new Date(now).toISOString(),
      readAt: null,
    };
    return this.#forUser(userId, async () => {
      // Saved first, so a reconnecting client can never miss it.
      await this.#store.add(notification);
      const event: NotificationEvent<Data> = { notification, unreadCount: await this.#store.unreadCount(userId) };
      this.#namespace.to(roomFor(userId)).emit(EVENTS.notification, event);
      return notification;
    });
  }

  /**
   * Sends the same notification to several users. Each gets their own copy. Returns the
   * copies, one per user (duplicates in `userIds` are notified once).
   *
   * If some users can't be notified (e.g. the store fails for them), the others still are,
   * and it throws a `NotifyManyError` with the copies that were sent and the users that
   * failed, so you can retry only those. An invalid `userIds` entry or input throws a
   * `TypeError` before anyone is notified.
   */
  async notifyMany<Data = unknown>(userIds: readonly string[], input: NotificationInput<Data>): Promise<Notification<Data>[]> {
    const users = [...new Set(userIds)];
    users.forEach(checkUserId);
    checkInput(input);
    const results = await Promise.allSettled(users.map((userId) => this.notify(userId, input)));
    const notifications: Notification<Data>[] = [];
    const failures: NotifyManyFailure[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") notifications.push(result.value);
      else failures.push({ userId: users[i]!, error: result.reason });
    });
    if (failures.length > 0) throw new NotifyManyError(notifications, failures);
    return notifications;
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
    return this.#forUser(userId, async () => {
      const readAt = new Date(this.#now()).toISOString();
      await this.#store.markRead(userId, ids, readAt);
      const unreadCount = await this.#store.unreadCount(userId);
      const event: ReadEvent = { ids: ids === "all" ? "all" : [...ids], readAt, unreadCount };
      this.#namespace.to(roomFor(userId)).emit(EVENTS.read, event);
      return { unreadCount };
    });
  }

  /**
   * Deletes all of a user's notifications, for example when their account is deleted, and
   * tells all the user's tabs and devices, so their lists empty too.
   */
  async deleteAll(userId: string): Promise<void> {
    checkUserId(userId);
    return this.#forUser(userId, async () => {
      await this.#store.deleteAll(userId);
      const event: DeletedEvent = { ids: "all", unreadCount: 0 };
      this.#namespace.to(roomFor(userId)).emit(EVENTS.deleted, event);
    });
  }

  /** Whether the user has at least one connected tab or device, on any server. */
  async isOnline(userId: string): Promise<boolean> {
    checkUserId(userId);
    return (await this.#namespace.in(roomFor(userId)).fetchSockets()).length > 0;
  }

  /**
   * Runs one change of a user's notifications (notify, markRead, deleteAll) after the previous one
   * finished. Each change saves, counts, then emits; if two ran at once, a client could get
   * them out of order, e.g. a notification shown as unread after "all read" already covered it.
   * Ordering holds per server: changes for one user on two servers at the same moment can
   * still cross.
   */
  #forUser<T>(userId: string, change: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(userId) ?? Promise.resolve();
    const result = previous.then(change, change);
    const done = result.then(
      () => {},
      () => {},
    );
    this.#queues.set(userId, done);
    // Forget the user once nothing is queued, so the map doesn't grow with every user ever seen.
    void done.then(() => {
      if (this.#queues.get(userId) === done) this.#queues.delete(userId);
    });
    return result;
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

function checkInput(input: NotificationInput<unknown>): void {
  if (!input || typeof input.type !== "string" || input.type === "") {
    throw new TypeError('realtime-notify-kit: a notification needs a type, e.g. { type: "order.shipped" }.');
  }
}
