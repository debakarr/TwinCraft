import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { SessionRouter } from "@/components/SessionRouter";
import { Home } from "@/views/Home";
import {
  createSession,
  makeSessionInput,
  registerView,
  resetViews,
  type ViewProps,
} from "@/lib/views";

afterEach(() => {
  resetViews();
});

describe("Home view tiles from registry", () => {
  it("renders newly registered showOnHome views without editing Home.tsx and hides disabled views", () => {
    (globalThis as unknown as { __APP_VERSION__: string }).__APP_VERSION__ = "1.3.0";

    registerView({
      kind: "sync",
      label: "Custom Sync Tile",
      description: "Dynamically registered sync view",
      icon: "RefreshCw",
      showOnHome: true,
      enabled: true,
      inputs: [
        { slot: "left", label: "Left", kind: "folder", required: true },
        { slot: "right", label: "Right", kind: "folder", required: true },
      ],
      accepts: () => true,
      load: () => import("@/views/FolderCompareView"),
    });
    registerView({
      kind: "folder-merge",
      label: "Hidden Disabled View",
      description: "Should not appear",
      icon: "FolderGit2",
      showOnHome: true,
      enabled: false,
      inputs: [],
      accepts: () => true,
      load: () => import("@/views/FolderCompareView"),
    });

    const html = renderToStaticMarkup(<Home />);
    expect(html).toContain("Folder Compare");
    expect(html).toContain("Text Compare");
    expect(html).toContain("Text Merge");
    expect(html).toContain("Custom Sync Tile");
    expect(html).not.toContain("Hidden Disabled View");
  });
});

describe("SessionRouter", () => {
  it("renders an actionable unavailable-view alert for disabled/unknown views", () => {
    registerView({
      kind: "folder-merge",
      label: "Disabled Folder Merge",
      description: "Temporarily disabled",
      icon: "FolderGit2",
      showOnHome: false,
      enabled: false,
      inputs: [],
      accepts: () => true,
      load: () => import("@/views/FolderMergeView"),
    });
    const disabledSession = createSession(
      {
        left: makeSessionInput("left", "mem://d1/L", "L", "folder"),
        base: makeSessionInput("base", "mem://d2/B", "B", "folder"),
      },
      { view: "folder-merge" }
    );

    const html = renderToStaticMarkup(
      <SessionRouter
        session={disabledSession}
        onUpdateSession={() => {}}
        onOpen={() => {}}
        onClose={() => {}}
      />
    );
    expect(html).toContain("Unavailable view");
    expect(html).toContain("folder-merge");
    expect(html).toContain("Close session");
  });

  it("lazy-loads a fake registered view via its load() hook", async () => {
    const FakeView = ({ session }: ViewProps) => (
      <div data-testid="fake-view">Loaded fake: {session.id}</div>
    );
    const loader = vi.fn(async () => ({ default: FakeView }));

    registerView({
      kind: "sync",
      label: "Fake Sync",
      description: "Fake test view",
      icon: "RefreshCw",
      showOnHome: false,
      enabled: true,
      inputs: [],
      accepts: () => true,
      load: loader,
    });

    const session = createSession(
      { left: makeSessionInput("left", "mem://d1/L", "L", "folder") },
      { view: "sync" }
    );

    // React SSR renders Suspense fallback while triggering the lazy loader.
    const fallbackHtml = renderToStaticMarkup(
      <SessionRouter
        session={session}
        onUpdateSession={() => {}}
        onOpen={() => {}}
        onClose={() => {}}
      />
    );
    expect(fallbackHtml).toContain("Loading Fake Sync");
    expect(loader).toHaveBeenCalledTimes(1);

    const mod = await loader.mock.results[0].value;
    const rendered = renderToStaticMarkup(
      <mod.default session={session} onUpdateSession={() => {}} onOpen={() => {}} />
    );
    expect(rendered).toContain(`Loaded fake: ${session.id}`);
  });
});

describe("ErrorBoundary per-session isolation", () => {
  it("renders Close session and Retry actions when an error is captured", () => {
    const boundary = new ErrorBoundary({
      children: <div>ok</div>,
      onReset: () => {},
      resetLabelKey: "feedback.action.closeSession",
      showRetry: true,
    });
    boundary.state = { error: new Error("Simulated view crash"), attempt: 0 };

    const html = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(html).toContain("Simulated view crash");
    expect(html).toContain("Close session");
    expect(html).toContain("Retry");
  });
});
