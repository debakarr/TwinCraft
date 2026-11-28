import { beforeEach, describe, expect, it, vi } from "vitest";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  };
}

async function freshStore() {
  vi.resetModules();
  return (await import("../onboardingStore")).useOnboardingStore;
}

describe("onboardingStore (#34)", () => {
  beforeEach(() => vi.stubGlobal("localStorage", memoryStorage()));

  it("skip is per launch, never persists, and showWelcomeAgain resets it", async () => {
    const s = await freshStore();
    s.getState().skipWelcome();
    expect((await freshStore()).getState().welcomeSkipped).toBe(false);
    s.getState().dismissWelcomeForever();
    expect((await freshStore()).getState().welcomeDismissed).toBe(true);
    s.getState().showWelcomeAgain();
    expect((await freshStore()).getState().welcomeDismissed).toBe(false);
  });

  it("remembers dismissed tips once and can reset them", async () => {
    const s = await freshStore();
    s.getState().dismissTip("view-text");
    s.getState().dismissTip("view-text");
    expect((await freshStore()).getState().dismissedTips).toEqual(["view-text"]);
    s.getState().resetTips();
    expect((await freshStore()).getState().dismissedTips).toEqual([]);
  });

  it("flags What's New only for an update, not a first run", async () => {
    const s = await freshStore();
    expect(s.getState().markVersionSeen("1.0.0")).toBe(false);
    expect(s.getState().whatsNewPending).toBe(false);
    const again = await freshStore();
    expect(again.getState().markVersionSeen("1.0.0")).toBe(false);
    expect(again.getState().markVersionSeen("1.1.0")).toBe(true);
    expect(again.getState().whatsNewPending).toBe(true);
    again.getState().dismissWhatsNew();
    expect(again.getState().whatsNewPending).toBe(false);
  });

  it("ignores corrupt storage", async () => {
    localStorage.setItem("twincraft.onboarding", "{not json");
    const s = await freshStore();
    expect(s.getState().welcomeDismissed).toBe(false);
    expect(s.getState().dismissedTips).toEqual([]);
  });
});
