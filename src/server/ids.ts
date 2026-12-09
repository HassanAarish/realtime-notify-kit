import { randomBytes } from "node:crypto";

const RANDOM_MAX = (1n << 64n) - 1n;

/** 64 random bits, halved so increments in the same millisecond can't overflow in practice. */
const randomPart = (): bigint => BigInt(`0x${randomBytes(8).toString("hex")}`) >> 1n;

/**
 * Creates an id generator. Each id is 12 hex digits of milliseconds since 1970, then 16 hex
 * digits that start random. Ids sort by creation time as plain strings, in any database,
 * which is what "newest first" and paging with `before` rely on.
 *
 * Ids from one generator always increase, like ULID's monotonic mode: in the same
 * millisecond (or if the clock moves backwards), the previous random part is increased by
 * one, so a burst of notifications keeps its order. Each Notifier has its own generator.
 */
export function createIdGenerator(): (now: number) => string {
  let lastTime = -1;
  let lastRandom = 0n;
  return (now) => {
    let time = now;
    let random: bigint;
    if (time <= lastTime) {
      time = lastTime;
      random = lastRandom + 1n;
      if (random > RANDOM_MAX) {
        time += 1; // 2^63 ids in one millisecond: move on to the next one
        random = randomPart();
      }
    } else {
      random = randomPart();
    }
    lastTime = time;
    lastRandom = random;
    return time.toString(16).padStart(12, "0") + random.toString(16).padStart(16, "0");
  };
}

const generate = createIdGenerator();

/** A new notification id from the current time, for custom stores and tests. Ids from this function always increase. */
export function newNotificationId(): string {
  return generate(Date.now());
}
