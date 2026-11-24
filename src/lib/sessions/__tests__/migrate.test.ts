import { describe, expect, it } from "vitest";
import v1Fixture from "./fixtures/v1.json";
import v2Fixture from "./fixtures/v2.json";
import v3Fixture from "./fixtures/v3.json";
import {
  APP_STORE_VERSION,
  BACKUP_KEY,
  createDebouncedStorage,
  isStrictlySerializable,
  migrateAppState,
  migrateV1ToV2,
  safeMigrateAppState,
  sessionInputsAlive,
  STORAGE_KEY,
  type SessionRecord,
  type TabState,
  type Workspace,
} from "@/lib/sessions";
import type { NavigationState } from "@/lib/views";

describe("golden migrations v1/v2/v3 -> v4", () => {
  it("migrates golden v1 payload without losing sessions, theme, fontSize, or unknown fields", () => {
    const migrated = migrateAppState(v1Fixture, 1);
    expect(migrated.version).toBe(APP_STORE_VERSION);
    expect(migrated.theme).toBe("dark");
    expect(migrated.fontSize).toBe(16);
    expect(migrated.unknownTopLevel).toEqual({ preserved: true });

    const sessions = migrated.sessions as SessionRecord[];
    expect(sessions).toHaveLength(4);

    const folderRec = sessions.find((s) => s.id === "v1-folder-1")!;
    expect(folderRec.descriptor.view).toBe("folder");
    expect(folderRec.descriptor.inputs.left?.path).toBe("mem://d1/proj-a");
    expect(folderRec.descriptor.inputs.right?.path).toBe("mem://d2/proj-b");
    expect(folderRec.customLegacyMeta).toBe("keep-on-record");

    const textRec = sessions.find((s) => s.id === "v1-text-1")!;
    expect(textRec.descriptor.view).toBe("text");
    expect(textRec.descriptor.formatId).toBe("text.typescript");
    expect(textRec.descriptor.inputs.left?.displayName).toBe("config.ts");

    const mergeRec = sessions.find((s) => s.id === "v1-merge-1")!;
    expect(mergeRec.descriptor.view).toBe("merge");
    expect(mergeRec.descriptor.inputs.left?.path).toBe("mem://f3/left.json");
    expect(mergeRec.descriptor.inputs.base?.path).toBe("mem://f4/base.json");
    expect(mergeRec.descriptor.inputs.right?.path).toBe("mem://f5/right.json");
    expect(mergeRec.descriptor.formatId).toBe("text.json");

    // Dead keys are preserved on migration and cleanly detected as needing re-pick.
    const deadRec = sessions.find((s) => s.id === "v1-dead-1")!;
    expect(deadRec.descriptor.inputs.left?.path).toBe("mem://f999/gone.md");
    expect(sessionInputsAlive(deadRec.descriptor)).toBe(false);

    // activeComparison + activeParams becomes ONE tab in workspace "Restored",
    // while comparisonStack becomes the tab's navigation history (not separate tabs).
    const tabs = migrated.tabs as TabState[];
    expect(tabs).toHaveLength(1);
    expect(tabs[0].navigation?.stack).toHaveLength(2);
    expect(tabs[0].navigation?.stack[0].view).toBe("folder");
    expect(tabs[0].navigation?.stack[1].view).toBe("text");
    expect(tabs[0].navigation?.index).toBe(1);

    const workspaces = migrated.workspaces as Workspace[];
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0].name).toBe("Restored");
    expect(workspaces[0].tabs).toHaveLength(1);
    expect(workspaces[0].activeTabId).toBe(tabs[0].id);
    expect(migrated.activeWorkspaceId).toBe(workspaces[0].id);

    expect(isStrictlySerializable(migrated)).toBe(true);
  });

  it("supports migrateV1ToV2 direct helper", () => {
    const v2 = migrateV1ToV2(v1Fixture);
    expect(v2.version).toBe(2);
    expect(v2.theme).toBe("dark");
    expect(v2.fontSize).toBe(16);
    expect(v2.sessions).toHaveLength(4);
    expect(v2.workspaces[0].name).toBe("Restored");
    expect(v2.autoRestore).toBe(true);
  });

  it("migrates golden v2 payload preserving comparisonRules and resolving formats", () => {
    const migrated = migrateAppState(v2Fixture, 2);
    expect(migrated.theme).toBe("light");
    expect(migrated.fontSize).toBe(15);
    const sessions = migrated.sessions as SessionRecord[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0].descriptor.formatId).toBe("table.csv");
    const tabs = migrated.tabs as TabState[];
    expect(tabs).toHaveLength(1);
  });

  it("migrates golden v3 payload preserving navigation stack options and creating Restored workspace", () => {
    const migrated = migrateAppState(v3Fixture, 3);
    const nav = migrated.navigation as NavigationState;
    expect(nav.stack).toHaveLength(2);
    expect(nav.index).toBe(1);
    expect(nav.stack[0].options?.scrollTop).toBe(120);
    expect(nav.stack[1].options?.scrollTop).toBe(340);
    expect(nav.stack[1].formatId).toBe("text.css");

    const workspaces = migrated.workspaces as Workspace[];
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0].name).toBe("Restored");
    expect(workspaces[0].tabs).toHaveLength(1);
    const tabId = workspaces[0].tabs[0].id;
    expect((workspaces[0].tabState[tabId] as Record<string, unknown>)?.scrollTop).toBe(340);
  });

  it("drops corrupt individual session records while keeping valid ones", () => {
    const payload = {
      theme: "light",
      fontSize: 14,
      sessions: [
        null,
        42,
        { broken: true },
        { id: "", type: "text" },
        {
          id: "good-1",
          name: "Valid",
          type: "text",
          left_path: "mem://f1/a.txt",
          right_path: "mem://f2/b.txt",
          created: 1,
          modified: 2,
        },
      ],
    };
    const migrated = migrateAppState(payload, 1);
    const sessions = migrated.sessions as SessionRecord[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe("good-1");
  });

  it("backs up raw payload and starts clean with visible notice when migration throws", () => {
    const backups = new Map<string, string>();
    // Trigger an exception inside migration via a hostile getter.
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "sessions", {
      enumerable: true,
      get() {
        throw new Error("corrupt getter");
      },
    });

    const res = safeMigrateAppState(hostile, 1, (k, v) => backups.set(k, v));
    expect(res.failed).toBe(true);
    expect(res.notice).toContain("backed up");
    expect(backups.has(BACKUP_KEY)).toBe(true);
    expect(res.state.version).toBe(APP_STORE_VERSION);
    expect(res.state.sessions).toEqual([]);
  });

  it("backs up corrupt JSON in localStorage without crashing on read", () => {
    const backing = new Map<string, string>([[STORAGE_KEY, "{not valid json!!!"]]);
    let corruptMsg: string | null = null;
    const ctrl = createDebouncedStorage(
      {
        getItem: (k) => backing.get(k) ?? null,
        setItem: (k, v) => {
          backing.set(k, v);
        },
        removeItem: (k) => {
          backing.delete(k);
        },
      },
      { onCorruptStorage: (m) => (corruptMsg = m) },
      0
    );

    expect(ctrl.storage.getItem(STORAGE_KEY)).toBeNull();
    expect(backing.get(BACKUP_KEY)).toBe("{not valid json!!!");
    expect(backing.has(STORAGE_KEY)).toBe(false);
    expect(corruptMsg).toContain("backed up");
  });
});
