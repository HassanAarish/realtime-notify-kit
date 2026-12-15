// Browser entry point: import { NotificationClient } from "realtime-notify-kit/client"
// It never imports server code, so bundlers keep it small.
export {
  NotificationClient,
  type NotificationClientOptions,
  type NotificationState,
  type ConnectionStatus,
} from "./client.js";
export { EVENTS, type Notification, type NotificationEvent, type ReadEvent, type DeletedEvent } from "../types.js";
