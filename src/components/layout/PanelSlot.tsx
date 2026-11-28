import { clsx } from "clsx";
import {
  Maximize2,
  Minimize2,
  PanelBottomClose,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  BOTTOM_PANEL_MIN,
  clamp,
  SIDE_PANEL_MAX,
  SIDE_PANEL_MIN,
  SIDE_PANEL_RAIL_WIDTH,
  type PanelSlotConfig,
} from "@/lib/layout";
import { Splitter } from "./Splitter";

export type PanelSlotSide = "left" | "right" | "bottom";

export interface PanelSlotProps {
  side: PanelSlotSide;
  config: PanelSlotConfig;
  visible: boolean;
  collapsed: boolean;
  size: number;
  min?: number;
  max?: number;
  defaultSize?: number;
  /** Below 900 px side panels render as overlay drawers rather than consuming main width. */
  overlay?: boolean;
  /** Focus the panel header when opened via keyboard. */
  focusToken?: number;
  onSizeChange: (size: number) => void;
  onSizeCommit: (size: number) => void;
  onToggleCollapsed?: () => void;
  onClose: () => void;
  onSelectTab: (tabId: string) => void;
}

/**
 * Fixed dockable/collapsible panel slot (left, right, or bottom).
 * - Labelled region (`role="region"`) with header, tab strip, collapse/maximize/close actions
 * - Side panels collapse to a 32 px icon rail
 * - Below 900 px side panels become overlay drawers so main content keeps its width
 * - Panel body scrolls independently; opening/closing never resets main scroll position
 * - Escape closes overlay/focused transient panel
 */
export function PanelSlot({
  side,
  config,
  visible,
  collapsed,
  size,
  min,
  max,
  defaultSize,
  overlay = false,
  focusToken = 0,
  onSizeChange,
  onSizeCommit,
  onToggleCollapsed,
  onClose,
  onSelectTab,
}: PanelSlotProps) {
  const [maximized, setMaximized] = useState(false);
  const [liveSize, setLiveSize] = useState<number | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const sectionId = useId();
  const prevFocusTokenRef = useRef(focusToken);

  const isSide = side === "left" || side === "right";
  const effectiveMin = min ?? (isSide ? SIDE_PANEL_MIN : BOTTOM_PANEL_MIN);
  const effectiveMax = max ?? (isSide ? SIDE_PANEL_MAX : 600);
  const effectiveSize = liveSize ?? size;

  const activeTab =
    config.tabs.find((t) => t.id === config.activeTabId) ?? config.tabs[0] ?? null;

  // Focus panel header only when explicitly triggered by keyboard (`focusToken` increments).
  useEffect(() => {
    if (visible && focusToken > 0 && focusToken !== prevFocusTokenRef.current) {
      prevFocusTokenRef.current = focusToken;
      headerRef.current?.focus();
    }
  }, [visible, focusToken]);

  // Escape closes overlay drawers immediately.
  useEffect(() => {
    if (!visible || !overlay) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, overlay, onClose]);

  if (!visible || config.tabs.length === 0) return null;

  const regionName =
    side === "left" ? "leftPanel" : side === "right" ? "rightPanel" : "bottomPanel";

  // Collapsed 32 px icon rail for side panels (non-overlay mode).
  if (isSide && collapsed && !overlay) {
    return (
      <aside
        id={sectionId}
        role="region"
        aria-label={config.ariaLabel ?? config.title}
        data-layout-region={regionName}
        data-testid={`panel-slot-${side}-rail`}
        style={{ width: SIDE_PANEL_RAIL_WIDTH }}
        className={clsx(
          "flex shrink-0 flex-col items-center gap-1 bg-tc-panel py-1.5 text-tc-text-muted",
          side === "left" ? "border-r border-tc-border" : "border-l border-tc-border"
        )}
      >
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label={`Expand ${config.title}`}
          title={`Expand ${config.title}`}
          data-testid={`panel-slot-${side}-expand`}
          className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
        >
          {side === "left" ? <PanelLeftOpen size={14} /> : <PanelRightOpen size={14} />}
        </button>
        {config.tabs.map((tab) => {
          const isActive = activeTab?.id === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              disabled={tab.disabled}
              title={tab.label}
              aria-label={tab.label}
              onClick={() => {
                onSelectTab(tab.id);
                onToggleCollapsed?.();
              }}
              className={clsx(
                "toolbar-btn flex h-6 w-6 items-center justify-center rounded text-[10px] font-semibold",
                isActive ? "bg-tc-blue/15 text-tc-blue" : "text-tc-text-muted hover:text-tc-text"
              )}
            >
              {tab.icon ?? tab.label.slice(0, 1).toUpperCase()}
            </button>
          );
        })}
      </aside>
    );
  }

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = config.tabs.filter((t) => !t.disabled);
    if (enabled.length < 2 || !activeTab) return;
    const idx = enabled.findIndex((t) => t.id === activeTab.id);
    if (idx < 0) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      onSelectTab(enabled[(idx + 1) % enabled.length].id);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      onSelectTab(enabled[(idx - 1 + enabled.length) % enabled.length].id);
    }
  };

  const panelStyle: React.CSSProperties = isSide
    ? {
        width: maximized
          ? "min(70vw, 720px)"
          : overlay
            ? `min(${Math.round(effectiveSize)}px, 85vw)`
            : Math.round(clamp(effectiveSize, effectiveMin, effectiveMax)),
      }
    : {
        height: maximized
          ? "65%"
          : Math.round(clamp(effectiveSize, effectiveMin, effectiveMax)),
      };

  const splitterEl = !overlay && !maximized && (
    <Splitter
      orientation={isSide ? "vertical" : "horizontal"}
      value={effectiveSize}
      unit="px"
      min={effectiveMin}
      max={effectiveMax}
      defaultValue={defaultSize}
      inverted={side === "right" || side === "bottom"}
      controlsId={sectionId}
      label={`Resize ${config.title}`}
      testId={`panel-splitter-${side}`}
      onChange={(next) => {
        setLiveSize(next);
        onSizeChange(next);
      }}
      onCommit={(finalVal) => {
        setLiveSize(null);
        onSizeCommit(finalVal);
      }}
    />
  );

  const panelSection = (
    <section
      id={sectionId}
      role="region"
      aria-label={config.ariaLabel ?? config.title}
      data-layout-region={regionName}
      data-testid={`panel-slot-${side}`}
      data-overlay={overlay ? "true" : undefined}
      onKeyDown={handlePanelKeyDown}
      style={panelStyle}
      className={clsx(
        "flex shrink-0 flex-col overflow-hidden bg-tc-panel text-xs text-tc-text",
        overlay &&
          "absolute inset-y-0 z-30 shadow-2xl border-tc-border",
        overlay && (side === "left" ? "left-0 border-r" : "right-0 border-l"),
        !overlay && side === "left" && "border-r border-tc-border h-full",
        !overlay && side === "right" && "border-l border-tc-border h-full",
        !overlay && side === "bottom" && "border-t border-tc-border w-full"
      )}
    >
      {/* Panel header */}
      <div
        ref={headerRef}
        tabIndex={-1}
        className="flex shrink-0 items-center justify-between gap-2 border-b border-tc-border bg-tc-bg/60 px-2 py-1 outline-none"
      >
        {config.tabs.length > 1 ? (
          <div
            role="tablist"
            aria-label={`${config.title} tabs`}
            onKeyDown={handleTabKeyDown}
            className="flex min-w-0 items-center gap-0.5 overflow-x-auto"
          >
            {config.tabs.map((tab) => {
              const selected = activeTab?.id === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  disabled={tab.disabled}
                  data-testid={`panel-tab-${side}-${tab.id}`}
                  onClick={() => onSelectTab(tab.id)}
                  className={clsx(
                    "inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-xs font-medium transition-colors",
                    selected
                      ? "bg-tc-blue/15 text-tc-blue"
                      : "text-tc-text-muted hover:text-tc-text",
                    tab.disabled && "cursor-not-allowed opacity-40"
                  )}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span className="rounded-full bg-tc-border px-1.5 text-[10px] tabular-nums text-tc-text">
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="truncate font-semibold uppercase tracking-wide text-[11px] text-tc-text-muted">
            {config.title}
          </span>
        )}

        <div className="flex shrink-0 items-center gap-0.5">
          {isSide && !overlay && onToggleCollapsed && (
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-label={`Collapse ${config.title} to rail`}
              title="Collapse to rail"
              data-testid={`panel-slot-${side}-collapse`}
              className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
            >
              {side === "left" ? <PanelLeftClose size={13} /> : <PanelRightClose size={13} />}
            </button>
          )}
          {config.allowMaximize !== false && !overlay && (
            <button
              type="button"
              onClick={() => setMaximized((m) => !m)}
              aria-label={maximized ? `Restore ${config.title} size` : `Maximize ${config.title}`}
              title={maximized ? "Restore panel size" : "Maximize panel"}
              data-testid={`panel-slot-${side}-maximize`}
              className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
            >
              {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${config.title}`}
            title={`Close ${config.title} (Esc)`}
            data-testid={`panel-slot-${side}-close`}
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            {side === "bottom" ? <PanelBottomClose size={13} /> : <X size={13} />}
          </button>
        </div>
      </div>

      {/* Independent scroll container so panel content never interferes with main scroll */}
      <div
        role="tabpanel"
        aria-label={activeTab?.label ?? config.title}
        className="min-h-0 flex-1 overflow-auto"
      >
        {activeTab?.content}
      </div>
    </section>
  );

  if (overlay) {
    return (
      <>
        <div
          aria-hidden="true"
          data-testid={`panel-overlay-backdrop-${side}`}
          onClick={onClose}
          className="absolute inset-0 z-20 bg-black/30"
        />
        {panelSection}
      </>
    );
  }

  if (side === "left") {
    return (
      <>
        {panelSection}
        {splitterEl}
      </>
    );
  }

  return (
    <>
      {splitterEl}
      {panelSection}
    </>
  );
}
