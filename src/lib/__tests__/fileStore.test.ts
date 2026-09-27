import { describe, it, expect, beforeEach } from "vitest";
import {
  __resetFileStoreForTests,
  aliveOrEmpty,
  deadDisplayNames,
  displayName,
  getDirFile,
  getStoredEntry,
  getStoredFile,
  isDeadKey,
  isStoredKey,
  rehydrateFileStore,
  removeStoredEntriesForDir,
  storeDirectory,
  storeFile,
  touchStoredEntry,
} from "../fileStore";

function makeFile(name: string, content: string): File {
  return new File([content], name, { type: "text/plain" });
}

beforeEach(() => {
  __resetFileStoreForTests();
});

describe("fileStore basics", () => {
  it("round-trips a stored file and strips the mem:// prefix for display", () => {
    const key = storeFile(makeFile("hello.txt", "hi"));
    expect(isStoredKey(key)).toBe(true);
    expect(getStoredFile(key)?.name).toBe("hello.txt");
    expect(displayName(key)).toBe("hello.txt");
    expect(isDeadKey(key)).toBe(false);
  });

  it("treats plain paths as non-stored keys", () => {
    expect(isStoredKey("/tmp/a.txt")).toBe(false);
    expect(displayName("/tmp/a.txt")).toBe("/tmp/a.txt");
    expect(isDeadKey("/tmp/a.txt")).toBe(false);
  });
});

describe("dead-key helpers", () => {
  it("flags unknown mem:// keys as dead, known ones as alive", () => {
    const live = storeFile(makeFile("live.txt", "x"));
    expect(isDeadKey("mem://f999/gone.txt")).toBe(true);
    expect(isDeadKey(live)).toBe(false);
    expect(isDeadKey("")).toBe(false);
    expect(isDeadKey(undefined)).toBe(false);
    expect(isDeadKey(null)).toBe(false);
  });

  it("aliveOrEmpty resets dead keys to empty string", () => {
    const live = storeFile(makeFile("live.txt", "x"));
    expect(aliveOrEmpty("mem://f999/gone.txt")).toBe("");
    expect(aliveOrEmpty(live)).toBe(live);
    expect(aliveOrEmpty("")).toBe("");
    expect(aliveOrEmpty(undefined)).toBe("");
  });

  it("deadDisplayNames reports only the dead keys by display name", () => {
    const live = storeFile(makeFile("live.txt", "x"));
    expect(deadDisplayNames(["mem://f999/gone.txt", live, "", undefined])).toEqual([
      "gone.txt",
    ]);
  });
});

describe("removeStoredEntriesForDir", () => {
  it("removes a deleted folder's descendants so they don't reappear", () => {
    const files = new Map<string, File>([
      ["sub/a.txt", makeFile("a.txt", "a")],
      ["sub/nested/b.txt", makeFile("b.txt", "b")],
      ["sub-other.txt", makeFile("sub-other.txt", "keep")],
      ["top.txt", makeFile("top.txt", "keep")],
    ]);
    const dirKey = storeDirectory("L", files);
    removeStoredEntriesForDir(dirKey, "sub");
    const entry = getStoredEntry(dirKey);
    expect(entry?.kind).toBe("dir");
    if (entry?.kind !== "dir") throw new Error("unreachable");
    expect([...entry.files.keys()].sort()).toEqual(["sub-other.txt", "top.txt"]);
    expect(getDirFile(dirKey, "sub/a.txt")).toBeUndefined();
  });

  it("is a no-op for unknown dir keys", () => {
    expect(() => removeStoredEntriesForDir("mem://d999/nope", "sub")).not.toThrow();
  });
});

describe("persistence safety without IndexedDB (node)", () => {
  it("touchStoredEntry never throws, even for missing keys", () => {
    const key = storeFile(makeFile("a.txt", "a"));
    expect(() => touchStoredEntry(key)).not.toThrow();
    expect(() => touchStoredEntry("mem://f999/nope")).not.toThrow();
  });

  it("rehydrate resolves and preserves in-memory entries", async () => {
    const key = storeFile(makeFile("kept.txt", "kept"));
    await expect(rehydrateFileStore()).resolves.toBeUndefined();
    expect(getStoredFile(key)?.name).toBe("kept.txt");
    // Idempotent: a second call keeps working.
    await expect(rehydrateFileStore()).resolves.toBeUndefined();
    expect(isDeadKey(key)).toBe(false);
  });
});

describe("pruneFileStore", () => {
  it("drops entries that nothing references and keeps the rest", async () => {
    const { pruneFileStore } = await import("../fileStore");
    const keep = storeFile(makeFile("keep.txt", "k"));
    const drop = storeFile(makeFile("drop.txt", "d"));
    await pruneFileStore([keep]);
    expect(isDeadKey(keep)).toBe(false);
    expect(isDeadKey(drop)).toBe(true);
  });
});

describe("referencedFileKeys", () => {
  it("collects keys from the active view, back stack and recent sessions only", async () => {
    const { referencedFileKeys } = await import("@/stores/appStore");
    const sessions = Array.from({ length: 25 }, (_, i) => ({
      id: String(i), name: "s", type: "text" as const, left_path: `L${i}`, right_path: `R${i}`, created: 0, modified: 0,
    }));
    const keys = referencedFileKeys({
      activeParams: { left: "A", right: "B", base: "C" },
      comparisonStack: [{ type: "folder", params: { left: "D", right: "E" } }],
      sessions,
    });
    expect(keys).toEqual(expect.arrayContaining(["A", "B", "C", "D", "E", "L0", "R19"]));
    expect(keys).not.toContain("L20");
  });
});
