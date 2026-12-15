import type { Socket } from "socket.io-client";
import { NotificationClient, type NotificationClientOptions } from "../src/client/index.js";
import type { Notification } from "../src/index.js";

export const TIMEOUT = Symbol("timeout");
type Responder = (event: string, payload: unknown) => unknown;

/**
 * A stand-in for a socket.io-client socket: the test plays the server, deciding how each
 * request is answered and when server events arrive.
 */
export class FakeSocket {
  connected = true;
  /** Whether Socket.IO itself would reconnect; false after the server refused the connection. */
  active = true;
  /** How many times `connect()` was called. */
  connects = 0;
  readonly sent: { event: string; payload: unknown }[] = [];

  connect(): this {
    this.connects++;
    return this;
  }
  readonly #handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  respond: Responder = (event) =>
    event === "notifications:list"
      ? { ok: true, notifications: [], hasMore: false, unreadCount: 0 }
      : { ok: true, unreadCount: 0 };

  on(event: string, handler: (...args: unknown[]) => void): this {
    if (!this.#handlers.has(event)) this.#handlers.set(event, new Set());
    this.#handlers.get(event)!.add(handler);
    return this;
  }

  off(event: string, handler: (...args: unknown[]) => void): this {
    this.#handlers.get(event)?.delete(handler);
    return this;
  }

  timeout(_ms: number) {
    return {
      emit: (event: string, payload: unknown, callback: (error: Error | null, response?: unknown) => void) => {
        this.sent.push({ event, payload });
        const response = this.respond(event, payload);
        // A promise lets a test hold the server's answer back, to replay races.
        void Promise.resolve(response).then((value) =>
          value === TIMEOUT ? callback(new Error("operation has timed out")) : callback(null, value),
        );
      },
    };
  }

  /** Plays a server event, or a connection event like "connect". */
  serverEmit(event: string, ...args: unknown[]): void {
    for (const handler of this.#handlers.get(event) ?? []) handler(...args);
  }

  listenerCount(): number {
    return [...this.#handlers.values()].reduce((sum, set) => sum + set.size, 0);
  }

  asSocket(): Socket {
    return this as unknown as Socket;
  }
}

/** Notifications for a user, newest first, with ids that sort like real ones. */
export function notifications(count: number, start = 0): Notification[] {
  return Array.from({ length: count }, (_, i) => {
    const n = start + count - 1 - i;
    return {
      id: String(n).padStart(28, "0"),
      userId: "alice",
      type: `n${n}`,
      createdAt: new Date(Date.UTC(2026, 11, 9, 12, 0, n)).toISOString(),
      readAt: null,
    };
  });
}

export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

export function makeClient(socket = new FakeSocket(), options: NotificationClientOptions = {}) {
  return { socket, client: new NotificationClient(socket.asSocket(), options) };
}
