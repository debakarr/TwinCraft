/**
 * Timestamp comparison with tolerance, DST normalization, and UTC/local wall-clock modes.
 * Pure, worker-safe, uses `Intl.DateTimeFormat` with the configured session timezone.
 */
import type { TimestampTest } from "./criteria";

const ONE_HOUR_MS = 3_600_000;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone?: string): Intl.DateTimeFormat {
  const key = timeZone ?? "__local__";
  let fmt = formatterCache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (formatterCache.size > 64) {
      const oldest = formatterCache.keys().next().value;
      if (oldest !== undefined) formatterCache.delete(oldest);
    }
    formatterCache.set(key, fmt);
  }
  return fmt;
}

/**
 * Convert an instant `ms` to its wall-clock timestamp represented as UTC epoch ms
 * in `timeZone` (or runtime local timezone when omitted), preserving sub-second ms.
 */
export function toWallClockMs(ms: number, timeZone?: string): number {
  const wholeSecMs = Math.floor(ms / 1000) * 1000;
  const subMs = ms - wholeSecMs;
  const parts = getFormatter(timeZone).formatToParts(new Date(wholeSecMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    switch (p.type) {
      case "year":
        year = Number(p.value);
        break;
      case "month":
        month = Number(p.value);
        break;
      case "day":
        day = Number(p.value);
        break;
      case "hour":
        hour = Number(p.value) % 24;
        break;
      case "minute":
        minute = Number(p.value);
        break;
      case "second":
        second = Number(p.value);
        break;
    }
  }
  return Date.UTC(year, month - 1, day, hour, minute, second) + subMs;
}

/**
 * Compute the timezone offset in milliseconds (`wallClockMs - utcMs`) at instant `ms`
 * using `Intl.DateTimeFormat` with `timeZone` (positive east of UTC, negative west).
 */
export function getTimezoneOffsetMs(ms: number, timeZone?: string): number {
  const wholeSecMs = Math.floor(ms / 1000) * 1000;
  return toWallClockMs(wholeSecMs, timeZone) - wholeSecMs;
}

export interface TimestampCompareResult {
  result: "equal" | "left_newer" | "right_newer";
  /** Signed effective difference in ms (`left - right`). */
  diffMs: number;
  /** True when 1-hour DST normalization caused the timestamps to match. */
  dstAdjusted: boolean;
  reason?: string;
}

/**
 * Compare two modification timestamps according to `TimestampTest`:
 * - Tolerance: `|diff| <= toleranceMs` -> `"equal"`.
 * - Timezone `"utc"`: compares absolute UTC instants.
 * - Timezone `"local"`: compares wall-clock fields in `sessionTimezone` (or local TZ).
 * - `ignoreDst`: when the two timestamps' timezone offsets in `sessionTimezone`
 *   differ by 1 hour (DST boundary / ambiguous hour), normalize before comparing.
 */
export function compareTimestamps(
  leftMs: number,
  rightMs: number,
  test: TimestampTest
): TimestampCompareResult {
  const tolerance = Math.max(0, test.toleranceMs);
  const rawDiff = leftMs - rightMs;

  if (test.timezone === "utc") {
    if (Math.abs(rawDiff) <= tolerance) {
      return { result: "equal", diffMs: rawDiff, dstAdjusted: false };
    }

    if (test.ignoreDst) {
      const tz = test.sessionTimezone;
      const offsetL = getTimezoneOffsetMs(leftMs, tz);
      const offsetR = getTimezoneOffsetMs(rightMs, tz);
      if (Math.abs(offsetL - offsetR) === ONE_HOUR_MS) {
        const wallDiff = (leftMs + offsetL) - (rightMs + offsetR);
        if (Math.abs(wallDiff) <= tolerance) {
          return {
            result: "equal",
            diffMs: wallDiff,
            dstAdjusted: true,
            reason: "timestamps equal after 1-hour DST offset normalization",
          };
        }
      }
    }

    return {
      result: rawDiff > 0 ? "left_newer" : "right_newer",
      diffMs: rawDiff,
      dstAdjusted: false,
      reason: rawDiff > 0 ? "left timestamp is newer" : "right timestamp is newer",
    };
  }

  // `timezone === "local"`: compare wall-clock fields in session timezone
  const tz = test.sessionTimezone;
  const offsetL = getTimezoneOffsetMs(leftMs, tz);
  const offsetR = getTimezoneOffsetMs(rightMs, tz);
  const wallDiff = (leftMs + offsetL) - (rightMs + offsetR);

  if (Math.abs(wallDiff) <= tolerance) {
    return { result: "equal", diffMs: wallDiff, dstAdjusted: false };
  }

  if (test.ignoreDst && Math.abs(offsetL - offsetR) === ONE_HOUR_MS) {
    if (Math.abs(rawDiff) <= tolerance) {
      return {
        result: "equal",
        diffMs: rawDiff,
        dstAdjusted: true,
        reason: "wall-clock timestamps equal after 1-hour DST offset normalization",
      };
    }
  }

  return {
    result: wallDiff > 0 ? "left_newer" : "right_newer",
    diffMs: wallDiff,
    dstAdjusted: false,
    reason: wallDiff > 0 ? "left local timestamp is newer" : "right local timestamp is newer",
  };
}
