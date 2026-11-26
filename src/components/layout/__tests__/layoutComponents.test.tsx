import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FocusModeRestoreBar,
  LayoutMenuButton,
  PanelSlot,
  ResponsiveToolbar,
  Splitter,
} from "@/components/layout";

describe("layout UI primitives (SSR markup & ARIA)", () => {
  it("renders Splitter with required separator ARIA attributes and keyboard focusability", () => {
    const html = renderToStaticMarkup(
      <Splitter
        orientation="vertical"
        value={0.5}
        unit="ratio"
        min={0.2}
        max={0.8}
        label="Resize panes"
        controlsId="left-pane"
        onChange={() => {}}
      />
    );
    expect(html).toContain('role="separator"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('aria-valuemin="20"');
    expect(html).toContain('aria-valuemax="80"');
    expect(html).toContain('aria-valuetext="50%"');
    expect(html).toContain('aria-label="Resize panes"');
    expect(html).toContain('aria-controls="left-pane"');
  });

  it("renders PanelSlot with labelled region, tabs, splitter, and collapsed rail", () => {
    const config = {
      title: "Inspector",
      tabs: [
        { id: "details", label: "Details", content: <div>Detail body</div> },
        { id: "log", label: "Log", content: <div>Log body</div> },
      ],
      activeTabId: "details",
    };

    const expandedHtml = renderToStaticMarkup(
      <PanelSlot
        side="right"
        config={config}
        visible
        collapsed={false}
        size={300}
        onSizeChange={() => {}}
        onSizeCommit={() => {}}
        onToggleCollapsed={() => {}}
        onClose={() => {}}
        onSelectTab={() => {}}
      />
    );
    expect(expandedHtml).toContain('role="region"');
    expect(expandedHtml).toContain('aria-label="Inspector"');
    expect(expandedHtml).toContain('role="tablist"');
    expect(expandedHtml).toContain('role="separator"');
    expect(expandedHtml).toContain("Detail body");

    const railHtml = renderToStaticMarkup(
      <PanelSlot
        side="right"
        config={config}
        visible
        collapsed
        size={300}
        onSizeChange={() => {}}
        onSizeCommit={() => {}}
        onToggleCollapsed={() => {}}
        onClose={() => {}}
        onSelectTab={() => {}}
      />
    );
    expect(railHtml).toContain('data-testid="panel-slot-right-rail"');
    expect(railHtml).toContain("width:32px");

    const overlayHtml = renderToStaticMarkup(
      <PanelSlot
        side="right"
        config={config}
        visible
        collapsed={false}
        size={300}
        overlay
        onSizeChange={() => {}}
        onSizeCommit={() => {}}
        onClose={() => {}}
        onSelectTab={() => {}}
      />
    );
    expect(overlayHtml).toContain('data-overlay="true"');
    expect(overlayHtml).toContain('data-testid="panel-overlay-backdrop-right"');
  });

  it("renders FocusModeRestoreBar, ResponsiveToolbar overflow, and LayoutMenuButton", () => {
    const restoreHtml = renderToStaticMarkup(<FocusModeRestoreBar onExit={() => {}} />);
    expect(restoreHtml).toContain("Exit Focus Mode");

    const narrowToolbar = renderToStaticMarkup(
      <ResponsiveToolbar narrow>
        <button type="button">Action</button>
      </ResponsiveToolbar>
    );
    expect(narrowToolbar).toContain('data-testid="toolbar-overflow-btn"');

    const menuHtml = renderToStaticMarkup(
      <LayoutMenuButton
        view="text"
        activePreset="side-by-side"
        focusMode={false}
        onSelectPreset={() => {}}
        onToggleFocusMode={() => {}}
        onResetLayout={() => {}}
      />
    );
    expect(menuHtml).toContain('data-testid="shell-layout-menu-btn"');
    expect(menuHtml).toContain('data-testid="shell-focus-mode-btn"');
  });
});
