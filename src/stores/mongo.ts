import type { Notification } from "../types.js";
import type { NotificationStore, StoreListOptions } from "./store.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The parts of a MongoDB collection this store uses. Any collection from the official
 * `mongodb` driver fits (`db.collection("notifications")`), as does one from Mongoose
 * (`mongoose.connection.collection("notifications")`).
 *
 * Parameters are typed loosely on purpose: a default `Collection<Document>` expects an
 * ObjectId `_id`, but this store uses the notification id (a string) as `_id`.
 */
export interface MongoCollectionLike {
  insertOne(doc: any, ...rest: any[]): Promise<unknown>;
  find(filter: any, options?: any): { toArray(): Promise<any[]> };
  updateMany(filter: any, update: any, ...rest: any[]): Promise<unknown>;
  countDocuments(filter: any, ...rest: any[]): Promise<number>;
  deleteMany(filter: any, ...rest: any[]): Promise<unknown>;
  createIndex(spec: any, options?: any): Promise<unknown>;
  /** Optional: lets `ensureIndexes` replace the TTL index when `expireAfterDays` changes. */
  dropIndex?(name: string, ...rest: any[]): Promise<unknown>;
}

/** MongoDB's IndexOptionsConflict: an index on the same keys exists with other options. */
const INDEX_OPTIONS_CONFLICT = 85;
/** The name MongoDB gives the `{ createdAt: 1 }` index. */
const TTL_INDEX_NAME = "createdAt_1";

const isIndexOptionsConflict = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === INDEX_OPTIONS_CONFLICT;
/* eslint-enable @typescript-eslint/no-explicit-any */

/** How a notification is stored: the id as `_id`, and times as dates (for the TTL index). */
interface NotificationDocument {
  _id: string;
  userId: string;
  type: string;
  title?: string;
  body?: string;
  data?: unknown;
  createdAt: Date;
  readAt: Date | null;
}

function toDocument(n: Notification): NotificationDocument {
  const { id, createdAt, readAt, ...rest } = n;
  return { _id: id, ...rest, createdAt: new Date(createdAt), readAt: readAt === null ? null : new Date(readAt) };
}

function fromDocument(doc: NotificationDocument): Notification {
  const { _id, createdAt, readAt, ...rest } = doc;
  return { id: _id, ...rest, createdAt: createdAt.toISOString(), readAt: readAt === null ? null : readAt.toISOString() };
}

/**
 * Keeps notifications in a MongoDB collection, one document per notification.
 *
 * ```ts
 * const store = new MongoStore(db.collection("notifications"));
 * await store.ensureIndexes({ expireAfterDays: 90 }); // once, at startup
 * ```
 */
export class MongoStore implements NotificationStore {
  readonly #collection: MongoCollectionLike;

  constructor(collection: MongoCollectionLike) {
    if (!collection) throw new TypeError("realtime-notify-kit: MongoStore needs a collection.");
    this.#collection = collection;
  }

  /**
   * Creates the indexes the queries need. Safe to call on every start. With
   * `expireAfterDays`, MongoDB also deletes notifications older than that automatically.
   * Changing `expireAfterDays` later replaces the old expiry index.
   */
  async ensureIndexes(options: { expireAfterDays?: number } = {}): Promise<void> {
    const { expireAfterDays } = options;
    if (expireAfterDays !== undefined && !(Number.isFinite(expireAfterDays) && expireAfterDays > 0)) {
      throw new TypeError("realtime-notify-kit: expireAfterDays must be a number of days greater than 0.");
    }
    await this.#collection.createIndex({ userId: 1, _id: -1 });
    await this.#collection.createIndex({ userId: 1, readAt: 1 });
    if (expireAfterDays === undefined) return;

    const ttl = { expireAfterSeconds: Math.round(expireAfterDays * 24 * 60 * 60) };
    try {
      await this.#collection.createIndex({ createdAt: 1 }, ttl);
    } catch (error) {
      // The index exists with another expiry, from an earlier expireAfterDays: replace it.
      if (!isIndexOptionsConflict(error)) throw error;
      if (typeof this.#collection.dropIndex !== "function") {
        throw new Error(
          `realtime-notify-kit: the "${TTL_INDEX_NAME}" index already exists with a different expiry. ` +
            `Drop it (db.collection.dropIndex("${TTL_INDEX_NAME}")) and start again.`,
          { cause: error },
        );
      }
      await this.#collection.dropIndex(TTL_INDEX_NAME);
      await this.#collection.createIndex({ createdAt: 1 }, ttl);
    }
  }

  async add(notification: Notification): Promise<void> {
    await this.#collection.insertOne(toDocument(notification));
  }

  async list(userId: string, { limit, before, unreadOnly }: StoreListOptions): Promise<Notification[]> {
    const filter: Record<string, unknown> = { userId };
    if (before !== undefined) filter._id = { $lt: before };
    if (unreadOnly) filter.readAt = null;
    const docs = await this.#collection.find(filter, { sort: { _id: -1 }, limit }).toArray();
    return (docs as NotificationDocument[]).map(fromDocument);
  }

  async markRead(userId: string, ids: readonly string[] | "all", readAt: string): Promise<void> {
    const filter: Record<string, unknown> = { userId, readAt: null };
    if (ids !== "all") filter._id = { $in: [...ids] };
    await this.#collection.updateMany(filter, { $set: { readAt: new Date(readAt) } });
  }

  async unreadCount(userId: string): Promise<number> {
    return this.#collection.countDocuments({ userId, readAt: null });
  }

  async deleteAll(userId: string): Promise<void> {
    await this.#collection.deleteMany({ userId });
  }
}
