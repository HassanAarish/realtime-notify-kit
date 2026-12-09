// React entry point: import { useNotifications } from "realtime-notify-kit/react"
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { NotificationClient, NotificationState } from "../client/client.js";
import type { Notification } from "../types.js";

export type { NotificationState, ConnectionStatus } from "../client/client.js";
export type { Notification } from "../types.js";

/** What `useNotifications` returns: the state, plus the actions. */
export interface UseNotificationsResult<Data = unknown> extends NotificationState<Data> {
  markRead: NotificationClient<Data>["markRead"];
  markAllRead: NotificationClient<Data>["markAllRead"];
  loadMore: NotificationClient<Data>["loadMore"];
  refresh: NotificationClient<Data>["refresh"];
}

/**
 * The user's notifications, unread count and connection status, re-rendering on every change.
 * Create the client once (for example in a module or a context), not on every render.
 *
 * ```tsx
 * const { notifications, unreadCount, markRead } = useNotifications(client);
 * ```
 */
export function useNotifications<Data = unknown>(client: NotificationClient<Data>): UseNotificationsResult<Data> {
  const state = useSyncExternalStore(client.subscribe, client.getState, client.getState);
  return {
    ...state,
    markRead: client.markRead,
    markAllRead: client.markAllRead,
    loadMore: client.loadMore,
    refresh: client.refresh,
  };
}

/**
 * Runs `handler` for each new notification as it arrives, for example to show a toast.
 * The latest `handler` is always used, so it can safely be an inline function.
 */
export function useOnNotification<Data = unknown>(
  client: NotificationClient<Data>,
  handler: (notification: Notification<Data>) => void,
): void {
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(() => client.onNotification((notification) => latest.current(notification)), [client]);
}
