import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDebouncedStorage,
  exportSessionsPayload,
  isAllowedImportPath,
  isStrictlySerializable,
  migrateAppState,
  sanitizeViewState,
  searchSessions,
  SessionLockedError,
  STORAGE_KEY,
  validateImportPayload,
  type SessionRecord,
} from "@/lib/sessions";
import { createSession, makeSessionInput } from "@/lib/views";
import { EMPTY_NAVIGATION, useAppStore } from "@/stores/appStore";
import { copyToSide, defaultFolderOptions, deleteEntry, syncFolders, compareFolders } from "@/lib/folderOps";
import { saveTextToFile } from "@/lib/api";
import { __resetFileStoreForTests, storeDirectory } from "@/lib/fileStore";
import { perfBudget } from "@/test/perfBudget";

function resetStore() {
  useAppStore.setState({
    theme: "light",
    fontSize: 14,
    sessions: [],
    folders: [],
    workspaces: [],
    activeWorkspaceId: null,
    tabs: [],
    activeTabId: null,
    closedTabs: [],
    pendingDirtyClose: null,
    autoRestore: true,
    navigation: EMPTY_NAVIGATION,
    activeComparison: null,
    activeParams: null,
    comparisonStack: [],
    storageHealth: { persisted: null, quotaError: null, migrationNotice: null },
  });
}

function makeTextDesc(left: string, right: string) {
  return createSession(
    {
      left: makeSessionInput("left", `mem://f1/${left}`, left, "file"),
      right: makeSessionInput("right", `mem://f2/${right}`, right, "file"),
    },
    { view: "text" }
  );
}

beforeEach(() => {
  resetStore();
  __resetFileStoreForTests();
});

describe("tabs, pinning, ordering, dirty guard, and reopen", () => {
  it("opens, reorders, pins, protects pinned on close-others/right, and reopens closed tabs", () => {
    const s = useAppStore.getState();
    const t1 = s.openTab(makeTextDesc("a.ts", "b.ts"), { title: "Tab 1" });
    const t2 = s.openTab(makeTextDesc("c.ts", "d.ts"), { title: "Tab 2" });
    const t3 = s.openTab(makeTextDesc("e.ts", "f.ts"), { title: "Tab 3" });

    expect(useAppStore.getState().tabs.map((t) => t.id)).toEqual([t1, t2, t3]);
    expect(useAppStore.getState().activeTabId).toBe(t3);

    // Reorder: move Tab 3 to index 0
    useAppStore.getState().reorderTabs(2, 0);
    expect(useAppStore.getState().tabs.map((t) => t.id)).toEqual([t3, t1, t2]);

    // Pin Tab 3, then close others keeping Tab 1 -> Tab 3 survives because it is pinned!
    useAppStore.getState().togglePinTab(t3);
    useAppStore.getState().requestCloseOtherTabs(t1);
    expect(useAppStore.getState().tabs.map((t) => t.id)).toEqual([t3, t1]);

    // Reopen closed tab -> Tab 2 comes back and becomes active
    useAppStore.getState().reopenClosedTab();
    expect(useAppStore.getState().tabs.map((t) => t.id)).toContain(t2);
    expect(useAppStore.getState().activeTabId).toBe(t2);

    // Cycle & jump by 1..9
    useAppStore.getState().activateTabByIndex(1);
    expect(useAppStore.getState().activeTabId).toBe(t3);
    useAppStore.getState().cycleTab(1);
    expect(useAppStore.getState().activeTabId).toBe(t1);
    useAppStore.getState().activateTabByIndex(9);
    expect(useAppStore.getState().activeTabId).toBe(t2);
  });

  it("never discards a dirty tab silently and prompts once on bulk close", () => {
    const s = useAppStore.getState();
    const t1 = s.openTab(makeTextDesc("a.txt", "b.txt"), { title: "Clean" });
    const t2 = s.openTab(makeTextDesc("c.txt", "d.txt"), { title: "Dirty A" });
    const t3 = s.openTab(makeTextDesc("e.txt", "f.txt"), { title: "Dirty B" });

    useAppStore.getState().setTabDirty(t2, true);
    useAppStore.getState().setTabDirty(t3, true);

    // Single dirty close -> queues pendingDirtyClose instead of closing
    useAppStore.getState().requestCloseTab(t2);
    expect(useAppStore.getState().tabs).toHaveLength(3);
    expect(useAppStore.getState().pendingDirtyClose?.dirtyTabIds).toEqual([t2]);

    // Cancel keeps it open
    useAppStore.getState().cancelDirtyClose();
    expect(useAppStore.getState().pendingDirtyClose).toBeNull();
    expect(useAppStore.getState().tabs).toHaveLength(3);

    // Bulk close others keeping t1 -> single prompt listing both dirty tabs
    useAppStore.getState().requestCloseOtherTabs(t1);
    expect(useAppStore.getState().pendingDirtyClose?.dirtyTabIds).toEqual([t2, t3]);
    expect(useAppStore.getState().tabs).toHaveLength(3);

    // Confirm discard closes both
    useAppStore.getState().confirmDiscardClose();
    expect(useAppStore.getState().tabs.map((t) => t.id)).toEqual([t1]);
    expect(useAppStore.getState().pendingDirtyClose).toBeNull();
  });
});

describe("workspaces", () => {
  it("saves tab order, active tab, and viewState snapshots, and loads in replace or append mode", () => {
    const t1 = useAppStore.getState().openTab(makeTextDesc("one.ts", "two.ts"), { title: "One" });
    useAppStore.getState().updateActiveSession({ options: { scrollTop: 180 } });
    const t2 = useAppStore.getState().openTab(makeTextDesc("three.ts", "four.ts"), { title: "Two" });
    useAppStore.getState().updateActiveSession({ options: { scrollTop: 420 } });
    useAppStore.getState().activateTab(t1);

    const ws = useAppStore.getState().saveWorkspace("Feature Work");
    expect(ws.tabs.map((t) => t.id)).toEqual([t1, t2]);
    expect(ws.activeTabId).toBe(t1);
    expect((ws.tabState[t1] as Record<string, unknown>).scrollTop).toBe(180);
    expect((ws.tabState[t2] as Record<string, unknown>).scrollTop).toBe(420);

    // Close all tabs, then load workspace (replace)
    useAppStore.getState().forceCloseTabs([t1, t2]);
    expect(useAppStore.getState().tabs).toHaveLength(0);

    expect(useAppStore.getState().loadWorkspace(ws.id, "replace")).toBe(true);
    expect(useAppStore.getState().tabs.map((t) => t.title)).toEqual(["One", "Two"]);
    expect(useAppStore.getState().activeTabId).toBe(t1);
    expect(useAppStore.getState().navigation.stack[0].options?.scrollTop).toBe(180);

    // Append mode adds copies alongside existing tabs
    useAppStore.getState().loadWorkspace(ws.id, "append");
    expect(useAppStore.getState().tabs).toHaveLength(4);

    // Rename, duplicate, reorder, delete
    useAppStore.getState().renameWorkspace(ws.id, "Renamed WS");
    const copy = useAppStore.getState().duplicateWorkspace(ws.id)!;
    expect(copy.name).toBe("Renamed WS (Copy)");
    useAppStore.getState().reorderWorkspaces(0, 1);
    expect(useAppStore.getState().workspaces[0].id).toBe(ws.id);
    useAppStore.getState().deleteWorkspace(copy.id);
    expect(useAppStore.getState().workspaces).toHaveLength(1);
  });
});

describe("lock enforcement in write layer and store", () => {
  it("rejects copyToSide, deleteEntry, syncFolders, and saveTextToFile when locked", async () => {
    const leftKey = storeDirectory("L", new Map([["a.txt", new File(["hello"], "a.txt")]]));
    const rightKey = storeDirectory("R", new Map([["b.txt", new File(["world"], "b.txt")]]));
    const folderRes = await compareFolders(leftKey, rightKey, defaultFolderOptions);

    await expect(
      copyToSide("left-to-right", leftKey, rightKey, "a.txt", { locked: true })
    ).rejects.toBeInstanceOf(SessionLockedError);

    await expect(
      deleteEntry("right", leftKey, rightKey, "b.txt", { locked: true })
    ).rejects.toBeInstanceOf(SessionLockedError);

    await expect(
      syncFolders(folderRes, leftKey, rightKey, "mirror", { locked: true })
    ).rejects.toBeInstanceOf(SessionLockedError);

    await expect(
      saveTextToFile(null, "out.txt", "content", { locked: true })
    ).rejects.toBeInstanceOf(SessionLockedError);
  });

  it("propagates session lock state to open tabs and requires explicit unlock", () => {
    const desc = makeTextDesc("x.txt", "y.txt");
    const rec = useAppStore.getState().createSessionRecord(desc, { name: "Locked Test" });
    useAppStore.getState().openSavedSession(rec.id);

    expect(useAppStore.getState().navigation.stack[0].readOnly).toBeFalsy();
    useAppStore.getState().setSessionLocked(rec.id, true);
    expect(useAppStore.getState().sessions[0].locked).toBe(true);
    expect(useAppStore.getState().navigation.stack[0].readOnly).toBe(true);

    // Updating view options does NOT silently unlock
    useAppStore.getState().updateActiveSession({ options: { scrollTop: 50 } });
    expect(useAppStore.getState().navigation.stack[0].readOnly).toBe(true);
    expect(useAppStore.getState().sessions[0].locked).toBe(true);

    // Explicit unlock
    useAppStore.getState().setSessionLocked(rec.id, false);
    expect(useAppStore.getState().navigation.stack[0].readOnly).toBeFalsy();
  });
});

describe("session search, folders, import/export, and serializability", () => {
  it("searches by name, path, format, and tags", () => {
    const s1 = useAppStore.getState().createSessionRecord(
      createSession(
        {
          left: makeSessionInput("left", "local:///repo/src/auth.ts", "auth.ts", "file"),
          right: makeSessionInput("right", "local:///repo/src/auth.old.ts", "auth.old.ts", "file"),
        },
        { view: "text", formatId: "text.typescript" }
      ),
      { name: "Auth Refactor", tags: ["security", "backend"] }
    );
    const s2 = useAppStore.getState().createSessionRecord(
      createSession(
        {
          left: makeSessionInput("left", "local:///data/q1.csv", "q1.csv", "file"),
          right: makeSessionInput("right", "local:///data/q2.csv", "q2.csv", "file"),
        },
        { view: "table", formatId: "table.csv" }
      ),
      { name: "Quarterly Metrics", tags: ["finance"] }
    );

    const all = [s1, s2];
    expect(searchSessions(all, "auth").map((s) => s.id)).toEqual([s1.id]);
    expect(searchSessions(all, "local:///data/q1").map((s) => s.id)).toEqual([s2.id]);
    expect(searchSessions(all, "typescript").map((s) => s.id)).toEqual([s1.id]);
    expect(searchSessions(all, "csv").map((s) => s.id)).toEqual([s2.id]);
    expect(searchSessions(all, "security").map((s) => s.id)).toEqual([s1.id]);
    expect(searchSessions(all, "finance metrics").map((s) => s.id)).toEqual([s2.id]);
  });

  it("refuses disallowed paths on import and accepts valid provider-qualified paths", () => {
    expect(isAllowedImportPath("mem://f1/a.txt")).toBe(true);
    expect(isAllowedImportPath("local:///Users/me/a.txt")).toBe(true);
    expect(isAllowedImportPath("zip://archive.zip!/a.txt")).toBe(true);
    expect(isAllowedImportPath("javascript:alert(1)")).toBe(false);
    expect(isAllowedImportPath("https://evil.example/a.txt")).toBe(false);
    expect(isAllowedImportPath("file:///etc/passwd")).toBe(false);
    expect(isAllowedImportPath("local:///repo/../../etc/passwd")).toBe(false);

    const rec = useAppStore.getState().createSessionRecord(makeTextDesc("ok.ts", "ok2.ts"), {
      name: "Good Session",
      tags: ["prod"],
    });
    const exported = exportSessionsPayload([rec], []);
    const evil = {
      ...exported,
      sessions: [
        ...exported.sessions,
        {
          ...exported.sessions[0],
          id: "evil-1",
          name: "Evil Session",
          descriptor: {
            ...exported.sessions[0].descriptor,
            inputs: {
              left: { slot: "left", path: "https://attacker.test/payload.js", displayName: "payload.js" },
            },
          },
        },
      ],
    };

    const res = validateImportPayload(evil);
    expect(res.valid).toHaveLength(1);
    expect(res.valid[0].name).toBe("Good Session");
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0].reason).toContain("Disallowed path");
  });

  it("strips File, ArrayBuffer, handles, and functions from viewState", () => {
    const dirtyState: Record<string, unknown> = {
      scrollTop: 120,
      wordWrap: true,
      badFile: new File(["x"], "x.txt"),
      badBuffer: new ArrayBuffer(16),
      badFn: () => "nope",
      badHandle: { kind: "file", getFile: async () => null },
    };
    const cleaned = sanitizeViewState(dirtyState);
    expect(cleaned).toEqual({ scrollTop: 120, wordWrap: true });
    expect(isStrictlySerializable(cleaned)).toBe(true);
  });

  it("folder delete reparents sessions without losing them", () => {
    const f = useAppStore.getState().createFolder("Work");
    const rec = useAppStore.getState().createSessionRecord(makeTextDesc("a.txt", "b.txt"), {
      folderId: f.id,
    });
    expect(useAppStore.getState().sessions[0].folderId).toBe(f.id);

    useAppStore.getState().deleteFolder(f.id);
    expect(useAppStore.getState().folders).toHaveLength(0);
    expect(useAppStore.getState().sessions.find((s) => s.id === rec.id)?.folderId).toBeNull();
  });
});

describe("debounced persistence and quota recovery", () => {
  it("debounces writes and flushes on demand", () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const ctrl = createDebouncedStorage(
      {
        getItem: () => null,
        setItem: (_k, v) => writes.push(v),
        removeItem: () => {},
      },
      {},
      350
    );

    ctrl.storage.setItem(STORAGE_KEY, '{"a":1}');
    ctrl.storage.setItem(STORAGE_KEY, '{"a":2}');
    ctrl.storage.setItem(STORAGE_KEY, '{"a":3}');
    expect(writes).toHaveLength(0);

    vi.advanceTimersByTime(350);
    expect(writes).toEqual(['{"a":3}']);

    ctrl.storage.setItem(STORAGE_KEY, '{"a":4}');
    ctrl.flush();
    expect(writes).toEqual(['{"a":3}', '{"a":4}']);
    vi.useRealTimers();
  });

  it("retries without large viewState on QuotaExceededError and surfaces a visible warning", () => {
    let saved = "";
    let quotaMsg: string | null = null;
    const ctrl = createDebouncedStorage(
      {
        getItem: () => saved || null,
        setItem: (_k, v) => {
          if (v.length > 500) {
            const err = new DOMException("Quota exceeded", "QuotaExceededError");
            throw err;
          }
          saved = v;
        },
        removeItem: () => {
          saved = "";
        },
      },
      { onQuotaError: (m) => (quotaMsg = m) },
      0
    );

    const bigPayload = JSON.stringify({
      version: 4,
      state: {
        sessions: [
          {
            id: "s1",
            name: "Big",
            descriptor: { id: "d1", view: "text", inputs: {}, options: { scrollTop: 99, huge: "x".repeat(2000) } },
            viewState: { huge: "y".repeat(2000) },
          },
        ],
        workspaces: [{ id: "w1", name: "W", tabs: [], activeTabId: null, tabState: { z: "z".repeat(2000) } }],
      },
    });

    ctrl.storage.setItem(STORAGE_KEY, bigPayload);
    expect(quotaMsg).toContain("Session settings could not be saved");
    expect(saved.length).toBeGreaterThan(0);
    const parsed = JSON.parse(saved) as { state: { sessions: SessionRecord[] } };
    expect(parsed.state.sessions[0].name).toBe("Big");
    expect(parsed.state.sessions[0].viewState).toEqual({});
  });
});

describe("performance budget: 500 sessions", () => {
  it("migrates and searches 500 sessions well under 100 ms", () => {
    const legacySessions = Array.from({ length: 500 }, (_, i) => ({
      id: `s-${i}`,
      name: `Comparison Session ${i}`,
      type: i % 3 === 0 ? "folder" : i % 3 === 1 ? "text" : "merge",
      left_path: `local:///work/dir-${i}/file-${i}.ts`,
      right_path: `local:///work/dir-${i}/file-${i}.bak.ts`,
      ...(i % 3 === 2 ? { base_path: `local:///work/dir-${i}/base-${i}.ts` } : {}),
      created: 1700000000000 + i,
      modified: 1700000000000 + i,
    }));

    const start = performance.now();
    const migrated = migrateAppState({ theme: "light", fontSize: 14, sessions: legacySessions }, 1);
    const records = migrated.sessions as SessionRecord[];
    // 421 % 3 === 1 -> text session with resolved text.typescript format
    const matches = searchSessions(records, "file-421 typescript");
    const elapsed = performance.now() - start;

    expect(records).toHaveLength(500);
    expect(matches.map((m) => m.id)).toEqual(["s-421"]);
    expect(elapsed).toBeLessThan(perfBudget(100));
  });
});
