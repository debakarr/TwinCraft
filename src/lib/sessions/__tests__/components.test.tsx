import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/stores/appStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/appStore")>();
  const mockUseAppStore = Object.assign(
    <T,>(selector?: (state: ReturnType<typeof actual.useAppStore.getState>) => T) => {
      const state = actual.useAppStore.getState();
      return selector ? selector(state) : state;
    },
    {
      getState: actual.useAppStore.getState,
      setState: actual.useAppStore.setState,
      subscribe: actual.useAppStore.subscribe,
      getInitialState: actual.useAppStore.getInitialState,
    }
  );
  return { ...actual, useAppStore: mockUseAppStore };
});

import { TabBar } from "@/components/TabBar";
import { SessionManagerModal } from "@/components/SessionManagerModal";
import { WorkspaceManagerModal } from "@/components/WorkspaceManagerModal";
import { VirtualSessionList } from "@/components/VirtualSessionList";
import { createSession, makeSessionInput } from "@/lib/views";
import { EMPTY_NAVIGATION, useAppStore } from "@/stores/appStore";
import type { SessionRecord } from "@/lib/sessions";
import { perfBudget } from "@/test/perfBudget";

beforeEach(() => {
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
    activeModal: null,
    navigation: EMPTY_NAVIGATION,
  });
});

describe("Session/Tab/Workspace UI components", () => {
  it("renders TabBar with pinned, dirty, locked, and title indicators", () => {
    const desc = createSession(
      {
        left: makeSessionInput("left", "local:///a.ts", "a.ts", "file"),
        right: makeSessionInput("right", "local:///b.ts", "b.ts", "file"),
      },
      { view: "text", readOnly: true }
    );
    const tabId = useAppStore.getState().openTab(desc, { title: "Alpha Tab", pinned: true });
    useAppStore.getState().setTabDirty(tabId, true);

    const html = renderToStaticMarkup(<TabBar />);
    expect(html).toContain("Alpha Tab");
    expect(html).toContain('data-pinned="true"');
    expect(html).toContain('data-dirty="true"');
    expect(html).toContain('data-locked="true"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
  });

  it("renders SessionManagerModal with columns, tags, and folders", () => {
    const folder = useAppStore.getState().createFolder("Release 2.0");
    useAppStore.getState().createSessionRecord(
      createSession(
        {
          left: makeSessionInput("left", "local:///src/index.ts", "index.ts", "file"),
          right: makeSessionInput("right", "local:///src/index.old.ts", "index.old.ts", "file"),
        },
        { view: "text", formatId: "text.typescript" }
      ),
      { name: "Entrypoint Diff", tags: ["critical"], folderId: folder.id, locked: true }
    );
    useAppStore.getState().setActiveModal("sessions");

    const html = renderToStaticMarkup(<SessionManagerModal />);
    expect(html).toContain("Session Manager");
    expect(html).toContain("Release 2.0");
    expect(html).toContain("Entrypoint Diff");
    expect(html).toContain("TypeScript");
    expect(html).toContain("critical");
    expect(html).toContain("Locked");
  });

  it("renders WorkspaceManagerModal with re-pick needed badge for missing mem:// files", () => {
    useAppStore.getState().openTab(
      createSession(
        {
          left: makeSessionInput("left", "mem://f999/missing.txt", "missing.txt", "file"),
          right: makeSessionInput("right", "mem://f998/also-missing.txt", "also-missing.txt", "file"),
        },
        { view: "text" }
      ),
      { title: "Stale Workspace Tab" }
    );
    useAppStore.getState().saveWorkspace("Saved WS");
    useAppStore.getState().setActiveModal("workspaces");

    const html = renderToStaticMarkup(<WorkspaceManagerModal />);
    expect(html).toContain("Saved WS");
    expect(html).toContain("Stale Workspace Tab");
    expect(html).toContain("re-pick needed");
    expect(html).toContain("missing.txt");
  });

  it("virtualizes 500 sessions in VirtualSessionList well under 100 ms with bounded DOM", () => {
    const records: SessionRecord[] = Array.from({ length: 500 }, (_, i) => ({
      id: `rec-${i}`,
      name: `Session ${i}`,
      descriptor: {
        id: `d-${i}`,
        view: "text",
        inputs: {
          left: makeSessionInput("left", `local:///f${i}.ts`, `f${i}.ts`, "file"),
          right: makeSessionInput("right", `local:///g${i}.ts`, `g${i}.ts`, "file"),
        },
        formatId: "text.typescript",
        createdAt: 1700000000000 + i,
      },
      viewState: {},
      locked: false,
      tags: i % 2 === 0 ? ["even"] : [],
      folderId: null,
      createdAt: 1700000000000 + i,
      updatedAt: 1700000000000 + i,
    }));

    const start = performance.now();
    const html = renderToStaticMarkup(
      <VirtualSessionList sessions={records} onOpen={() => {}} onRemove={() => {}} height={360} />
    );
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(perfBudget(100));
    // Renders visible window + overscan, NOT all 500 items
    expect(html).toContain("Session 0");
    expect(html).not.toContain("Session 499");
  });
});
