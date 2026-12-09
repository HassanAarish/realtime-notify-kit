import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as connect, type Socket } from "socket.io-client";
import { MemoryStore, Notifier, type NotificationStore, type NotifierOptions } from "../src/index.js";
import { NotificationClient, type NotificationClientOptions } from "../src/client/index.js";

/** Tokens the test server accepts, and the user each belongs to. */
export const TOKENS: Record<string, string> = { "token-alice": "alice", "token-bob": "bob" };

/** Waits until `check` stops throwing (or returns true), up to `timeoutMs`. */
export async function waitFor(check: () => unknown, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await check()) !== false) return; // async checks too
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw lastError ?? new Error("waitFor: timed out");
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A real Socket.IO server with a Notifier, on a random port. */
export async function startServer(options: Partial<NotifierOptions> & { store?: NotificationStore } = {}) {
  const http: HttpServer = createServer();
  const io = new Server(http);
  const store = options.store ?? new MemoryStore();
  const notifier = new Notifier({
    io,
    store,
    authenticate: (socket) => TOKENS[socket.handshake.auth.token as string] ?? null,
    ...options,
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const sockets: Socket[] = [];
  const clients: NotificationClient[] = [];

  return {
    io,
    store,
    notifier,
    url,
    /** A raw socket.io-client connection to the notifications namespace. */
    socket(token: string | undefined, namespace = "/notifications"): Socket {
      const socket = connect(url + namespace, {
        auth: token === undefined ? {} : { token },
        transports: ["websocket"],
        forceNew: true,
        reconnection: false,
      });
      sockets.push(socket);
      return socket;
    },
    /** A NotificationClient on a new connection, like one browser tab. */
    client(token: string, clientOptions: NotificationClientOptions = {}): NotificationClient {
      const client = new NotificationClient(this.socket(token), clientOptions);
      clients.push(client);
      return client;
    },
    async close(): Promise<void> {
      for (const client of clients) client.destroy();
      for (const socket of sockets) socket.disconnect();
      await new Promise<void>((resolve) => io.close(() => resolve()));
    },
  };
}
