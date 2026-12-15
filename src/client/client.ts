import type { Socket } from "socket.io-client";
import {
  EVENTS,
  type DeletedEvent,
  type ListResponse,
  type MarkReadRequest,
  type MarkReadResponse,
  type Notification,
  type NotificationEvent,
  type ReadEvent,
} from "../types.js";

/** Connection status, for showing "offline" or "sign in again" in your UI. */
export type ConnectionStatus = "connecting" | "connected" | "disconnected" | "unauthorized" | "error";

/** Everything your UI needs to render notifications. Replaced (never changed in place) on every update. */
export interface NotificationState<Data = unknown> {
  status: ConnectionStatus;
  /** Newest first. */
  notifications: Notification<Data>[];
  unreadCount: number;
  /** Whether `loadMore()` can load older notifications. */
  hasMore: boolean;
  /** Whether a page is loading (by `refresh()`, `loadMore()` or a reconnect). */
  loading: boolean;
  /** The last request error, e.g. "timeout" or "server-error", or `null`. */
  error: string | null;
}

export interface NotificationClientOptions {
  /** Notifications per page. Default: 20. */
  pageSize?: number;
  /** How long to wait for the server to answer a request. Default: 10 seconds. */
  timeoutMs?: number;
}

/** The Notifier's refusal when checking the user failed, rather than the user not being signed in. */
const SERVER_ERROR = "server-error";
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;

/**
 * Newest first, without duplicates. For the same id, `incoming` wins, unless `keepExisting`:
 * then incoming only adds notifications that weren't there.
 */
function merge<Data>(
  existing: Notification<Data>[],
  incoming: Notification<Data>[],
  keepExisting = false,
): Notification<Data>[] {
  const byId = new Map(existing.map((n) => [n.id, n]));
  for (const n of incoming) if (!keepExisting || !byId.has(n.id)) byId.set(n.id, n);
  return [...byId.values()].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/**
 * Keeps a user's notifications up to date in the browser: the list, the unread count and
 * the connection status. Works with any framework; for React, use `useNotifications`.
 *
 * ```ts
 * const socket = io("https://api.example.com/notifications", { auth: { token } });
 * const client = new NotificationClient(socket);
 * client.subscribe((state) => render(state));
 * client.onNotification((n) => showToast(n.title));
 * ```
 *
 * On every (re)connect it loads the newest page, so notifications sent while the user was
 * offline appear. Read state stays in sync across the user's tabs and devices.
 */
export class NotificationClient<Data = unknown> {
  readonly #socket: Socket;
  readonly #pageSize: number;
  readonly #timeoutMs: number;
  readonly #listeners = new Set<(state: NotificationState<Data>) => void>();
  readonly #notificationListeners = new Set<(notification: Notification<Data>) => void>();
  readonly #socketHandlers: [string, (...args: never[]) => void][];
  #state: NotificationState<Data>;
  /**
   * Counts live updates (new notifications, read changes). A request's answer is read on the
   * server before it's sent, so if live updates arrived while it was on its way, its count
   * and read states are older than what the client already shows.
   */
  #liveUpdates = 0;
  /** Counts deletions: a request's answer read before one would bring deleted notifications back. */
  #deletions = 0;
  /** Page requests on their way, for `loading`. */
  #listsInFlight = 0;
  /** The latest refresh on its way, which loadMore waits for. */
  #refreshing: Promise<void> | null = null;
  /** The loadMore on its way, so a second call doesn't load the same page again. */
  #loadingMore: Promise<void> | null = null;
  /** Reconnect attempts after the server refused the connection, for the backoff. */
  #retries = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(socket: Socket, options: NotificationClientOptions = {}) {
    if (!socket) throw new TypeError("realtime-notify-kit: NotificationClient needs a socket.io-client socket.");
    this.#socket = socket;
    this.#pageSize = options.pageSize ?? 20;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#state = {
      status: socket.connected ? "connected" : "connecting",
      notifications: [],
      unreadCount: 0,
      hasMore: false,
      loading: false,
      error: null,
    };

    this.#socketHandlers = [
      ["connect", () => {
        this.#retries = 0;
        this.#update({ status: "connected", error: null });
        void this.refresh();
      }],
      ["disconnect", () => this.#update({ status: "disconnected" })],
      ["connect_error", (error: Error) => {
        const unauthorized = error?.message === "unauthorized";
        this.#update({ status: unauthorized ? "unauthorized" : "error" });
        // The Notifier refused the connection because checking the user failed for a moment
        // (e.g. its database was down). Socket.IO doesn't reconnect after a refusal by the
        // server (`active` is false), so try again later.
        if (error?.message === SERVER_ERROR && !this.#socket.active) this.#retryLater();
      }],
      [EVENTS.notification, (event: NotificationEvent<Data>) => {
        this.#liveUpdates++;
        this.#update({
          notifications: merge(this.#state.notifications, [event.notification]),
          unreadCount: event.unreadCount,
        });
        for (const listener of this.#notificationListeners) listener(event.notification);
      }],
      [EVENTS.read, (event: ReadEvent) => {
        this.#liveUpdates++;
        this.#applyRead(event.ids, event.readAt, event.unreadCount);
      }],
      [EVENTS.deleted, (event: DeletedEvent) => {
        this.#liveUpdates++;
        this.#deletions++;
        this.#update({ notifications: [], unreadCount: event.unreadCount, hasMore: false });
      }],
    ];
    for (const [event, handler] of this.#socketHandlers) socket.on(event, handler as never);

    if (socket.connected) void this.refresh();
  }

  /** The current state. The same object until something changes (what React's useSyncExternalStore needs). */
  getState = (): NotificationState<Data> => this.#state;

  /** Calls `listener` on every change. Returns a function that stops it. */
  subscribe = (listener: (state: NotificationState<Data>) => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Calls `listener` for each new notification as it arrives, e.g. to show a toast. Returns a function that stops it. */
  onNotification = (listener: (notification: Notification<Data>) => void): (() => void) => {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  };

  /** Loads the newest page again and merges it in. Runs automatically on every (re)connect. */
  refresh = (): Promise<void> => {
    const refreshing = this.#refresh();
    this.#refreshing = refreshing;
    const done = () => {
      if (this.#refreshing === refreshing) this.#refreshing = null;
    };
    refreshing.then(done, done);
    return refreshing;
  };

  /**
   * Loads the next page of older notifications. While one is loading, calling it again returns
   * the same promise instead of loading the page twice. A refresh on its way is waited for first.
   */
  loadMore = (): Promise<void> => {
    this.#loadingMore ??= this.#loadMore().finally(() => {
      this.#loadingMore = null;
    });
    return this.#loadingMore;
  };

  /**
   * Marks notifications as read, including ones not loaded yet. Loaded ones update at once,
   * with the count; the server then confirms the count.
   */
  markRead = async (ids: string | readonly string[]): Promise<void> => {
    const list = [...new Set(typeof ids === "string" ? [ids] : ids)];
    if (list.length === 0) return;
    const unread = new Set(this.#state.notifications.filter((n) => n.readAt === null).map((n) => n.id));
    const changing = list.filter((id) => unread.has(id));
    if (changing.length > 0) {
      this.#applyRead(changing, new Date().toISOString(), Math.max(0, this.#state.unreadCount - changing.length));
    }
    await this.#markRead({ ids: list });
  };

  /** Marks every notification as read, including ones not loaded yet. */
  markAllRead = async (): Promise<void> => {
    this.#applyRead("all", new Date().toISOString(), 0);
    await this.#markRead({ all: true });
  };

  /** Stops listening to the socket. Doesn't disconnect it: you created it, so you close it. */
  destroy = (): void => {
    clearTimeout(this.#retryTimer);
    for (const [event, handler] of this.#socketHandlers) this.#socket.off(event, handler as never);
    this.#listeners.clear();
    this.#notificationListeners.clear();
  };

  async #refresh(): Promise<void> {
    // The newest notification already shown. Live ones that arrive during the request are newer.
    const newestKnown = this.#state.notifications[0]?.id;
    const response = await this.#list({ limit: this.#pageSize });
    if (!response) return;
    const { stale } = response;
    const oldestInPage = response.notifications.at(-1)?.id;
    // More notifications arrived while offline than fit in one page: the page doesn't reach
    // back to what was shown, and the ones in between are unknown. Drop the older ones, so
    // loadMore() continues right after this page and nothing is skipped.
    const gap =
      response.hasMore && newestKnown !== undefined && oldestInPage !== undefined && newestKnown < oldestInPage;
    const kept = gap ? this.#state.notifications.filter((n) => n.id >= oldestInPage) : this.#state.notifications;
    const notifications = merge(kept, response.notifications, stale);
    // Older pages loaded before a reconnect are kept, so their "has more" still applies.
    const keptOlder = notifications.length > response.notifications.length;
    this.#update({
      notifications,
      unreadCount: stale ? this.#state.unreadCount : response.unreadCount,
      hasMore: gap || (keptOlder ? this.#state.hasMore : response.hasMore),
    });
  }

  async #loadMore(): Promise<void> {
    // A refresh can drop the older notifications (see #refresh): continue from what it leaves.
    if (this.#refreshing) await this.#refreshing;
    const oldest = this.#state.notifications.at(-1);
    if (!this.#state.hasMore || !oldest) return;
    const response = await this.#list({ limit: this.#pageSize, before: oldest.id });
    if (!response) return;
    // A refresh that started meanwhile dropped the notification this page continues from:
    // adding the page would leave a gap above it.
    if (!this.#state.notifications.some((n) => n.id === oldest.id)) return;
    this.#update({
      notifications: merge(this.#state.notifications, response.notifications, response.stale),
      unreadCount: response.stale ? this.#state.unreadCount : response.unreadCount,
      hasMore: response.hasMore,
    });
  }

  async #list(
    request: { limit: number; before?: string },
  ): Promise<(Extract<ListResponse<Data>, { ok: true }> & { stale: boolean }) | null> {
    this.#listsInFlight++;
    this.#update({ loading: true });
    const updatesBefore = this.#liveUpdates;
    const deletionsBefore = this.#deletions;
    let response: ListResponse<Data>;
    try {
      response = await this.#request<ListResponse<Data>>(EVENTS.list, request);
    } finally {
      this.#listsInFlight--;
      // Another page request may still be on its way.
      this.#update({ loading: this.#listsInFlight > 0 });
    }
    if (!response.ok) {
      this.#update({ error: response.error });
      return null;
    }
    this.#update({ error: null });
    // Read before the user's notifications were deleted: they're gone now.
    if (this.#deletions !== deletionsBefore) return null;
    return { ...response, stale: this.#liveUpdates !== updatesBefore };
  }

  async #markRead(request: MarkReadRequest): Promise<void> {
    const updatesBefore = this.#liveUpdates;
    const response = await this.#request<MarkReadResponse>(EVENTS.markRead, request);
    // A live update that came meanwhile already brought a newer count.
    if (response.ok) {
      this.#update({ error: null, ...(this.#liveUpdates === updatesBefore && { unreadCount: response.unreadCount }) });
    } else {
      // The optimistic update may be wrong: reload what the server has.
      this.#update({ error: response.error });
      await this.refresh();
    }
  }

  /** Emits with an acknowledgement, failing with "timeout" or "offline" instead of hanging. */
  #request<T extends { ok: boolean }>(event: string, payload: unknown): Promise<T | { ok: false; error: string }> {
    if (!this.#socket.connected) return Promise.resolve({ ok: false, error: "offline" });
    return new Promise((resolve) => {
      this.#socket.timeout(this.#timeoutMs).emit(event, payload, (error: Error | null, response: T) => {
        resolve(error ? { ok: false, error: "timeout" } : response);
      });
    });
  }

  /** Reconnects after 1, 2, 4… seconds, at most 30 seconds apart. */
  #retryLater(): void {
    clearTimeout(this.#retryTimer);
    const delay = Math.min(RETRY_BASE_MS * 2 ** this.#retries, RETRY_MAX_MS);
    this.#retries++;
    this.#retryTimer = setTimeout(() => {
      if (!this.#socket.connected && !this.#socket.active) this.#socket.connect();
    }, delay);
  }

  #applyRead(ids: readonly string[] | "all", readAt: string, unreadCount: number): void {
    const wanted = ids === "all" ? null : new Set(ids);
    this.#update({
      notifications: this.#state.notifications.map((n) =>
        n.readAt === null && (wanted === null || wanted.has(n.id)) ? { ...n, readAt } : n,
      ),
      unreadCount,
    });
  }

  #update(changes: Partial<NotificationState<Data>>): void {
    this.#state = { ...this.#state, ...changes };
    for (const listener of this.#listeners) listener(this.#state);
  }
}
