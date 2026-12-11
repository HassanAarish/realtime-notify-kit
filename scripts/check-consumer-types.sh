#!/usr/bin/env bash
# Packs the package, installs it in a throwaway project, and type-checks typical user code
# for all three entry points (server, client, React) in a CommonJS, an ES module and a
# bundler-style TypeScript project. Then loads the server and client entries with require()
# and import. This catches packaging problems the package's own tests can't see.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK:?}"' EXIT

cd "$ROOT"
npm pack --pack-destination "$WORK" >/dev/null
cd "$WORK"
npm init -y >/dev/null
npm install --no-audit --no-fund ./realtime-notify-kit-*.tgz socket.io socket.io-client mongodb react @types/react typescript @types/node >/dev/null

cat > server.ts <<'TS'
import { createServer } from "node:http";
import { Server } from "socket.io";
import { MongoClient } from "mongodb";
import { Notifier, MongoStore, MemoryStore, type Notification, type NotificationStore } from "realtime-notify-kit";

async function main(): Promise<void> {
  const io = new Server(createServer());
  const stores: NotificationStore[] = [new MongoStore(new MongoClient("mongodb://localhost").db("app").collection("notifications")), new MemoryStore()];
  const notifier = new Notifier({ io, store: stores[0]!, authenticate: (socket) => String(socket.handshake.auth.token) });
  const sent: Notification<{ bookId: string }> = await notifier.notify("user-1", { type: "book.available", data: { bookId: "b1" } });
  console.log(sent.data?.bookId, await notifier.unreadCount("user-1"));
}
void main;
TS

cat > client.ts <<'TS'
import { io } from "socket.io-client";
import { NotificationClient, type NotificationState } from "realtime-notify-kit/client";
import { useNotifications, useOnNotification } from "realtime-notify-kit/react";

const client = new NotificationClient<{ bookId: string }>(io("/notifications", { auth: { token: "x" } }));
client.subscribe((state: NotificationState<{ bookId: string }>) => console.log(state.unreadCount, state.notifications[0]?.data?.bookId));
export function useBell(): number {
  useOnNotification(client, (n) => console.log(n.title));
  return useNotifications(client).unreadCount;
}
TS

status=0
for mode in "commonjs:nodenext:nodenext" "module:nodenext:nodenext" "module:bundler:esnext"; do
  IFS=: read -r type resolution module <<< "$mode"
  npm pkg set type="$type" >/dev/null
  if npx tsc --noEmit --strict --esModuleInterop --skipLibCheck --module "$module" --moduleResolution "$resolution" --lib es2022,dom server.ts client.ts; then
    echo "✓ types OK in a ${type} project (moduleResolution: ${resolution})"
  else
    echo "✗ type errors in a ${type} project (moduleResolution: ${resolution})"
    status=1
  fi
done

npm pkg set type=commonjs >/dev/null
node -e 'require(require("path").resolve("node_modules/realtime-notify-kit")); console.log("✓ main works (tools that ignore exports)")'
node -e 'const { Notifier } = require("realtime-notify-kit"); const { NotificationClient } = require("realtime-notify-kit/client"); if (typeof Notifier !== "function" || typeof NotificationClient !== "function") process.exit(1); console.log("✓ require() works")'
node --input-type=module -e 'const { Notifier } = await import("realtime-notify-kit"); const { NotificationClient } = await import("realtime-notify-kit/client"); const { useNotifications } = await import("realtime-notify-kit/react"); if (typeof Notifier !== "function" || typeof NotificationClient !== "function" || typeof useNotifications !== "function") process.exit(1); console.log("✓ import works")'
exit $status
