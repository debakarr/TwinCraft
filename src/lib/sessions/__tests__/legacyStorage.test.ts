import { describe, expect, it } from "vitest";
import { LEGACY_APP_BACKUP_KEY, LEGACY_APP_STORAGE_KEY } from "@/lib/legacyNames";
import {
  BACKUP_KEY,
  importLegacyAppStorage,
  LEGACY_BACKUP_KEY,
  LEGACY_STORAGE_KEY,
  STORAGE_KEY,
} from "../legacyStorage";

function memory(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
  };
}

const LEGACY = JSON.stringify({ state: { theme: "dark", fontSize: 17 }, version: 4 });
const CURRENT = JSON.stringify({ state: { theme: "light" }, version: 4 });

describe("importLegacyAppStorage (#83)", () => {
  it("legacy only: copies to the new key and leaves the legacy key untouched", () => {
    const s = memory({ [LEGACY_STORAGE_KEY]: LEGACY });
    const r = importLegacyAppStorage(s);
    expect(r.imported).toBe(true);
    expect(s.map.get(STORAGE_KEY)).toBe(LEGACY);
    expect(s.map.get(LEGACY_STORAGE_KEY)).toBe(LEGACY);
  });

  it("new only: does nothing", () => {
    const s = memory({ [STORAGE_KEY]: CURRENT });
    expect(importLegacyAppStorage(s).imported).toBe(false);
    expect(s.map.get(STORAGE_KEY)).toBe(CURRENT);
  });

  it("both valid: the new key wins and the legacy key is untouched", () => {
    const s = memory({ [STORAGE_KEY]: CURRENT, [LEGACY_STORAGE_KEY]: LEGACY });
    expect(importLegacyAppStorage(s).imported).toBe(false);
    expect(s.map.get(STORAGE_KEY)).toBe(CURRENT);
    expect(s.map.get(LEGACY_STORAGE_KEY)).toBe(LEGACY);
  });

  it("new corrupt, legacy valid: keeps the corrupt payload as a backup, then imports", () => {
    const s = memory({ [STORAGE_KEY]: "{not json", [LEGACY_STORAGE_KEY]: LEGACY });
    const r = importLegacyAppStorage(s);
    expect(r).toMatchObject({ imported: true, preservedCorrupt: true });
    expect(s.map.get(BACKUP_KEY)).toBe("{not json");
    expect(s.map.get(STORAGE_KEY)).toBe(LEGACY);
  });

  it("new valid, legacy corrupt: does nothing", () => {
    const s = memory({ [STORAGE_KEY]: CURRENT, [LEGACY_STORAGE_KEY]: "{oops" });
    expect(importLegacyAppStorage(s).imported).toBe(false);
    expect(s.map.get(STORAGE_KEY)).toBe(CURRENT);
    expect(s.map.get(LEGACY_STORAGE_KEY)).toBe("{oops");
  });

  it("both corrupt: changes nothing so the normal recovery path runs", () => {
    const s = memory({ [STORAGE_KEY]: "{a", [LEGACY_STORAGE_KEY]: "{b" });
    const r = importLegacyAppStorage(s);
    expect(r.imported).toBe(false);
    expect([...s.map.entries()]).toEqual([
      [STORAGE_KEY, "{a"],
      [LEGACY_STORAGE_KEY, "{b"],
    ]);
  });

  it("copies the legacy backup once and never overwrites an existing backup", () => {
    const first = memory({ [LEGACY_BACKUP_KEY]: "old-backup" });
    expect(importLegacyAppStorage(first).importedBackup).toBe(true);
    expect(first.map.get(BACKUP_KEY)).toBe("old-backup");

    const second = memory({ [LEGACY_BACKUP_KEY]: "old-backup", [BACKUP_KEY]: "new-backup" });
    expect(importLegacyAppStorage(second).importedBackup).toBe(false);
    expect(second.map.get(BACKUP_KEY)).toBe("new-backup");
  });

  it("is idempotent: a second boot reads only the new key", () => {
    const s = memory({ [LEGACY_STORAGE_KEY]: LEGACY });
    importLegacyAppStorage(s);
    s.map.set(STORAGE_KEY, CURRENT); // the app saved newer state
    expect(importLegacyAppStorage(s).imported).toBe(false);
    expect(s.map.get(STORAGE_KEY)).toBe(CURRENT);
  });

  it("does not throw when storage rejects writes", () => {
    const s = {
      getItem: (k: string) => (k === LEGACY_STORAGE_KEY ? LEGACY : null),
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(importLegacyAppStorage(s).imported).toBe(false);
  });

  it("previous-name app state wins over the oldest key", () => {
    const prev = JSON.stringify({ state: { theme: "dark" }, version: 4 });
    const s = memory({ [LEGACY_APP_STORAGE_KEY]: prev, [LEGACY_STORAGE_KEY]: LEGACY });
    importLegacyAppStorage(s);
    expect(s.map.get(STORAGE_KEY)).toBe(prev);
    expect(s.map.get(LEGACY_APP_STORAGE_KEY)).toBe(prev);
  });

  it("previous-name backup is imported when no backup exists", () => {
    const s = memory({ [LEGACY_APP_BACKUP_KEY]: "{\"b\":1}" });
    expect(importLegacyAppStorage(s).importedBackup).toBe(true);
    expect(s.map.get(BACKUP_KEY)).toBe("{\"b\":1}");
  });

  it("copies other previous-prefix keys and never overwrites existing ones", () => {
    const s = memory({
      "diverge.settings": "old-settings",
      "diverge.layout": "old-layout",
      "twincraft.layout": "new-layout",
    });
    const r = importLegacyAppStorage(s);
    expect(r.importedOther).toBe(1);
    expect(s.map.get("twincraft.settings")).toBe("old-settings");
    expect(s.map.get("twincraft.layout")).toBe("new-layout");
    expect(s.map.get("diverge.settings")).toBe("old-settings");
  });

  it("is a no-op on the second run", () => {
    const s = memory({ "diverge.settings": "x" });
    importLegacyAppStorage(s);
    const r = importLegacyAppStorage(s);
    expect(r).toEqual({ imported: false, preservedCorrupt: false, importedBackup: false, importedOther: 0 });
  });
});
