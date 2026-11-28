import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { announce, getAnnouncement, resetAnnouncer } from "@/lib/a11y";

describe("announce() (#32)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    resetAnnouncer();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetAnnouncer();
  });

  it("announces immediately, then throttles to one message per second keeping only the latest", () => {
    announce("Difference 1 of 12");
    expect(getAnnouncement().polite.trim()).toBe("Difference 1 of 12");

    announce("Difference 2 of 12");
    announce("Difference 3 of 12");
    announce("Difference 4 of 12");
    expect(getAnnouncement().polite.trim()).toBe("Difference 1 of 12");

    vi.advanceTimersByTime(1000);
    expect(getAnnouncement().polite.trim()).toBe("Difference 4 of 12");
  });

  it("never delays assertive messages and re-announces identical text", () => {
    announce("Saved");
    const first = getAnnouncement().seq;
    announce("Copy failed", { assertive: true });
    const a = getAnnouncement();
    expect(a.assertive.trim()).toBe("Copy failed");
    expect(a.polite).toBe("");
    expect(a.seq).toBe(first + 1);

    vi.advanceTimersByTime(1000);
    announce("Saved");
    vi.advanceTimersByTime(1000);
    announce("Saved");
    // The text differs by a trailing no-break space so assistive tech speaks it again.
    expect(getAnnouncement().polite).not.toBe("");
    expect(getAnnouncement().seq).toBeGreaterThan(first + 1);
  });

  it("ignores blank messages", () => {
    announce("   ");
    expect(getAnnouncement().seq).toBe(0);
  });
});
