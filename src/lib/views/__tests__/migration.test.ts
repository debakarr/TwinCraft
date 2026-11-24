import { beforeEach, describe, expect, it } from "vitest";
import {
  APP_STORE_VERSION,
  EMPTY_NAVIGATION,
  activeSessionOf,
  migrateAppState,
  referencedFileKeys,
  useAppStore,
} from "@/stores/appStore";
import { createSession, makeSessionInput, type NavigationState } from "@/lib/views";

beforeEach(() => {
  useAppStore.setState({
    navigation: EMPTY_NAVIGATION,
    activeComparison: null,
    activeParams: null,
    comparisonStack: [],
    sessions: [],
    folders: [],
    workspaces: [],
    activeWorkspaceId: null,
    tabs: [],
    activeTabId: null,
    closedTabs: [],
    pendingDirtyClose: null,
  });
});

describe("store migration v1/v2 -> v3 -> v4", () => {
  it("is on store version 4", () => {
    expect(APP_STORE_VERSION).toBe(4);
  });

  it("migrates legacy activeComparison + activeParams + comparisonStack into navigation stack with resolved formats", () => {
    const v2Payload = {
      theme: "dark",
      fontSize: 15,
      activeComparison: "text",
      activeParams: { left: "mem://f1/app.ts", right: "mem://f2/app.ts" },
      comparisonStack: [
        { type: "folder", params: { left: "mem://d1/left", right: "mem://d2/right" } },
      ],
      unknownField: "preserve-me",
    };

    const migrated = migrateAppState(v2Payload, 2);
    expect(migrated.unknownField).toBe("preserve-me");

    const nav = migrated.navigation as NavigationState;
    expect(nav.stack).toHaveLength(2);
    expect(nav.index).toBe(1);

    expect(nav.stack[0].view).toBe("folder");
    expect(nav.stack[0].inputs.left?.path).toBe("mem://d1/left");
    expect(nav.stack[0].inputs.right?.path).toBe("mem://d2/right");

    expect(nav.stack[1].view).toBe("text");
    expect(nav.stack[1].formatId).toBe("text.typescript");
    expect(nav.stack[1].inputs.left?.displayName).toBe("app.ts");
  });

  it("hydrates missing formatId on already-migrated descriptors at restore time", () => {
    const v3Payload = {
      navigation: {
        stack: [
          {
            id: "s1",
            view: "table",
            inputs: {
              left: makeSessionInput("left", "mem://f1/metrics.csv", "metrics.csv", "file"),
            },
            createdAt: 1,
          },
        ],
        index: 0,
      },
    };

    const migrated = migrateAppState(v3Payload, 3);
    const nav = migrated.navigation as NavigationState;
    expect(nav.stack[0].formatId).toBe("table.csv");
  });
});

describe("navigation stack actions", () => {
  it("pushes, goes back, goes forward, preserves options/rules/format, and truncates forward history on new open", () => {
    const folderSess = createSession(
      {
        left: makeSessionInput("left", "mem://d1/L", "L", "folder"),
        right: makeSessionInput("right", "mem://d2/R", "R", "folder"),
      },
      { view: "folder", options: { scrollTop: 240 } }
    );
    const textSess = createSession(
      {
        left: makeSessionInput("left", "mem://f1/a.ts", "a.ts", "file"),
        right: makeSessionInput("right", "mem://f2/a.ts", "a.ts", "file"),
      },
      { formatId: "text.typescript", rules: { case: "insensitive" }, options: { scrollTop: 80 } }
    );
    const csvSess = createSession(
      {
        left: makeSessionInput("left", "mem://f3/d.csv", "d.csv", "file"),
        right: makeSessionInput("right", "mem://f4/d.csv", "d.csv", "file"),
      },
      { formatId: "table.csv" }
    );

    const store = useAppStore.getState();
    store.openSession(folderSess);
    store.openSession(textSess);
    expect(useAppStore.getState().navigation.index).toBe(1);
    expect(activeSessionOf(useAppStore.getState().navigation)?.view).toBe("text");

    // Update options on active session (e.g. scroll position changed).
    useAppStore.getState().updateActiveSession({ options: { scrollTop: 310 } });
    expect(activeSessionOf(useAppStore.getState().navigation)?.options?.scrollTop).toBe(310);

    // Go back -> restores folder with scrollTop 240.
    useAppStore.getState().goBack();
    const afterBack = activeSessionOf(useAppStore.getState().navigation);
    expect(afterBack?.view).toBe("folder");
    expect(afterBack?.options?.scrollTop).toBe(240);
    expect(useAppStore.getState().navigation.stack).toHaveLength(2);

    // Go forward -> restores text with updated scrollTop 310, formatId, and rules.
    useAppStore.getState().goForward();
    const afterForward = activeSessionOf(useAppStore.getState().navigation);
    expect(afterForward?.view).toBe("text");
    expect(afterForward?.formatId).toBe("text.typescript");
    expect(afterForward?.rules).toEqual({ case: "insensitive" });
    expect(afterForward?.options?.scrollTop).toBe(310);

    // Go back then open a new session -> truncates forward history.
    useAppStore.getState().goBack();
    useAppStore.getState().openSession(csvSess);
    expect(useAppStore.getState().navigation.stack.map((s) => s.view)).toEqual(["folder", "table"]);
    expect(useAppStore.getState().navigation.index).toBe(1);
  });

  it("collects referencedFileKeys across active, back, and forward navigation frames", () => {
    const s1 = createSession(
      {
        left: makeSessionInput("left", "mem://d1/L", "L", "folder"),
        right: makeSessionInput("right", "mem://d2/R", "R", "folder"),
      },
      { view: "folder" }
    );
    const s2 = createSession(
      {
        left: makeSessionInput("left", "mem://f3/a.txt", "a.txt", "file"),
        right: makeSessionInput("right", "mem://f4/b.txt", "b.txt", "file"),
      },
      { view: "text" }
    );
    const keys = referencedFileKeys({
      navigation: { stack: [s1, s2], index: 0 },
      sessions: [],
    });
    expect(keys).toEqual(
      expect.arrayContaining(["mem://d1/L", "mem://d2/R", "mem://f3/a.txt", "mem://f4/b.txt"])
    );
  });
});
