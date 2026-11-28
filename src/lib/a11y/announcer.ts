/**
 * Screen-reader announcements (#32). Messages are throttled to one per second:
 * while throttled only the latest message is kept, so rapid updates (for
 * example holding the next-difference key) never flood the user.
 */
import { useSyncExternalStore } from "react";

export interface Announcement {
  polite: string;
  assertive: string;
  seq: number;
}

const MIN_INTERVAL_MS = 1000;
let state: Announcement = { polite: "", assertive: "", seq: 0 };
let lastAt = 0;
let pending: { message: string; assertive: boolean } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit(message: string, assertive: boolean) {
  lastAt = Date.now();
  // Alternate a trailing no-break space so an identical message is announced again.
  const text = state.seq % 2 === 0 ? message : `${message} `;
  state = {
    polite: assertive ? "" : text,
    assertive: assertive ? text : "",
    seq: state.seq + 1,
  };
  listeners.forEach((l) => l());
}

/** Announce a message to assistive technology. Errors should pass `assertive: true`. */
export function announce(message: string, opts: { assertive?: boolean } = {}): void {
  const text = message.trim();
  if (!text) return;
  const assertive = opts.assertive === true;
  const wait = MIN_INTERVAL_MS - (Date.now() - lastAt);
  // Assertive messages are important and never delayed.
  if (assertive || wait <= 0) {
    if (timer) clearTimeout(timer);
    timer = null;
    pending = null;
    emit(text, assertive);
    return;
  }
  pending = { message: text, assertive };
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      const next = pending;
      pending = null;
      if (next) emit(next.message, next.assertive);
    }, wait);
  }
}

export function getAnnouncement(): Announcement {
  return state;
}

export function subscribeAnnouncements(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAnnouncement(): Announcement {
  return useSyncExternalStore(subscribeAnnouncements, getAnnouncement, getAnnouncement);
}

/** Test helper. */
export function resetAnnouncer(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  pending = null;
  lastAt = 0;
  state = { polite: "", assertive: "", seq: 0 };
  listeners.forEach((l) => l());
}
