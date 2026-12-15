// Server entry point: import { Notifier, MongoStore } from "realtime-notify-kit"
export {
  AuthUnavailableError,
  Notifier,
  NotifyManyError,
  type NotifierOptions,
  type NotifyManyFailure,
} from "./server/notifier.js";
export { newNotificationId, createIdGenerator } from "./server/ids.js";
export { MemoryStore } from "./stores/memory.js";
export { MongoStore, type MongoCollectionLike } from "./stores/mongo.js";
export type { NotificationStore, StoreListOptions } from "./stores/store.js";
export {
  EVENTS,
  type Notification,
  type NotificationInput,
  type NotificationPage,
  type ListOptions,
  type NotificationEvent,
  type ReadEvent,
  type DeletedEvent,
  type ListRequest,
  type ListResponse,
  type MarkReadRequest,
  type MarkReadResponse,
} from "./types.js";
