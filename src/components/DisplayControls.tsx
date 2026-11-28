import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { clsx } from "clsx";
import {
  Columns2,
  Rows2,
  Pilcrow,
  SlidersHorizontal,
  PanelBottom,
  RotateCcw,
  X,
} from "lucide-react";
import {
  DEFAULT_TEXT_DISPLAY_SETTINGS,
  FONT_FAMILY_OPTIONS,
  type DiffVisibility,
  type TextDisplaySettings,
  type TextLayout,
} from "@/lib/views/textDisplay";

export interface DisplayControlsProps {
  settings: TextDisplaySettings;
  /** Effective layout (may be over-under on narrow screens when not explicitly pinned). */
  effectiveLayout: TextLayout;
  autoNarrowLayout: boolean;
  onChange: (patch: Partial<TextDisplaySettings>) => void;
  onSaveAsDefault?: () => void;
  onColumnLineChange?: (col: number | null) => void;
  formatLabel?: string;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  disabled?: boolean;
}

const VISIBILITY_OPTIONS: ReadonlyArray<{ value: DiffVisibility; label: string }> = [
  { value: "all", label: "All lines" },
  { value: "differences", label: "Differences" },
  { value: "context", label: "Context" },
  { value: "same", label: "Same only" },
  { value: "none", label: "Collapsed" },
];

export function DisplayControls({
  settings,
  effectiveLayout,
  autoNarrowLayout,
  onChange,
  onSaveAsDefault,
  onColumnLineChange,
  formatLabel,
  detailsOpen,
  onToggleDetails,
  disabled,
}: DisplayControlsProps) {
  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const updatePos = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = 320;
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width));
      setPopoverPos({ top: rect.bottom + 6, left });
    };
    updatePos();
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("resize", updatePos);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", updatePos);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const showContextInput =
    settings.visibility === "differences" || settings.visibility === "context";

  const toggleLayout = () => {
    const next: TextLayout = effectiveLayout === "side-by-side" ? "over-under" : "side-by-side";
    onChange({ layout: next, layoutPinned: true });
  };

  return (
    <div ref={containerRef} className="relative flex items-center gap-1">
      <select
        aria-label="Diff visibility mode"
        title="Diff visibility mode"
        data-testid="visibility-mode-select"
        disabled={disabled}
        value={settings.visibility}
        onChange={(e) => onChange({ visibility: e.target.value as DiffVisibility })}
        className="rounded-md border border-tc-border bg-tc-bg px-1.5 py-1 text-xs text-tc-text disabled:opacity-40"
      >
        {VISIBILITY_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>

      {showContextInput && (
        <label className="flex items-center gap-1 text-xs text-tc-text-muted" title="Context lines around differences">
          <span className="sr-only">Context lines</span>
          <input
            type="number"
            min={0}
            max={50}
            aria-label="Context lines"
            data-testid="context-lines-input"
            value={settings.contextLines}
            onChange={(e) => {
              const val = Number(e.target.value);
              if (Number.isFinite(val)) {
                onChange({ contextLines: Math.max(0, Math.min(50, Math.round(val))) });
              }
            }}
            className="w-12 rounded-md border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text text-center"
          />
        </label>
      )}

      <button
        type="button"
        title={
          effectiveLayout === "side-by-side"
            ? "Switch to Over-Under layout"
            : `Switch to Side-by-Side layout${autoNarrowLayout ? " (auto over-under on narrow view)" : ""}`
        }
        aria-label={`Layout: ${effectiveLayout === "over-under" ? "Over-Under" : "Side-by-Side"}`}
        aria-pressed={effectiveLayout === "over-under"}
        data-testid="layout-toggle-btn"
        disabled={disabled}
        onClick={toggleLayout}
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          effectiveLayout === "over-under"
            ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        {effectiveLayout === "over-under" ? <Rows2 size={14} /> : <Columns2 size={14} />}
        {effectiveLayout === "over-under" ? "Over-Under" : "Side-by-Side"}
      </button>

      <button
        type="button"
        title="Toggle visible whitespace (spaces, tabs, line endings)"
        aria-label="Toggle visible whitespace"
        aria-pressed={settings.showWhitespace}
        data-testid="whitespace-toggle-btn"
        disabled={disabled}
        onClick={() => onChange({ showWhitespace: !settings.showWhitespace })}
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium",
          settings.showWhitespace
            ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <Pilcrow size={14} />
      </button>

      <button
        type="button"
        title="Toggle details panel (Text, Hex, Alignment, File info, Preview)"
        aria-label="Toggle details panel"
        aria-pressed={detailsOpen}
        data-testid="details-panel-toggle-btn"
        disabled={disabled}
        onClick={onToggleDetails}
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium",
          detailsOpen
            ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <PanelBottom size={14} />
        Details
      </button>

      <button
        ref={triggerRef}
        type="button"
        title="Display & appearance settings"
        aria-label="Display and appearance settings"
        aria-expanded={open}
        data-testid="display-settings-btn"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          open
            ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <SlidersHorizontal size={14} />
        Display
      </button>

      {open &&
        popoverPos &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Display and appearance settings"
            data-testid="display-settings-popover"
            style={{ position: "fixed", top: popoverPos.top, left: popoverPos.left }}
            className="z-50 w-[320px] max-h-[80vh] overflow-y-auto rounded-lg border border-tc-border bg-tc-panel p-3 text-xs text-tc-text shadow-xl"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold">Display &amp; Appearance</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  title="Reset display settings to defaults"
                  aria-label="Reset display settings"
                  data-testid="display-reset-btn"
                  onClick={() => onChange({ ...DEFAULT_TEXT_DISPLAY_SETTINGS, layoutPinned: false })}
                  className="rounded p-0.5 text-tc-text-muted hover:text-tc-text"
                >
                  <RotateCcw size={13} />
                </button>
                <button
                  type="button"
                  aria-label="Close display settings"
                  onClick={() => setOpen(false)}
                  className="rounded p-0.5 text-tc-text-muted hover:text-tc-text"
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            <div className="space-y-2.5">
              {/* Font family */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">Font family</span>
                <select
                  aria-label="Font family"
                  data-testid="display-font-family-select"
                  value={settings.fontFamily}
                  onChange={(e) => onChange({ fontFamily: e.target.value })}
                  className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs"
                >
                  {FONT_FAMILY_OPTIONS.map((f) => (
                    <option key={f.id} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </label>

              {/* Font size */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">Font size ({settings.fontSize}px)</span>
                <input
                  type="range"
                  min={10}
                  max={24}
                  step={1}
                  aria-label="Font size"
                  data-testid="display-font-size-slider"
                  value={settings.fontSize}
                  onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
                  className="w-32"
                />
              </label>

              {/* Zoom 50-200% */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">Zoom ({settings.zoom}%)</span>
                <input
                  type="range"
                  min={50}
                  max={200}
                  step={10}
                  aria-label="Zoom"
                  data-testid="display-zoom-slider"
                  value={settings.zoom}
                  onChange={(e) => onChange({ zoom: Number(e.target.value) })}
                  className="w-32"
                />
              </label>

              {/* Extra line spacing 0-8 px */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">
                  Extra line spacing (+{settings.extraLineSpacing}px)
                </span>
                <input
                  type="range"
                  min={0}
                  max={8}
                  step={1}
                  aria-label="Extra line spacing"
                  data-testid="display-line-spacing-slider"
                  value={settings.extraLineSpacing}
                  onChange={(e) => onChange({ extraLineSpacing: Number(e.target.value) })}
                  className="w-32"
                />
              </label>

              {/* Column line (persisted per format) */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">
                  Column guide{formatLabel ? ` (${formatLabel})` : ""}
                </span>
                <select
                  aria-label="Column guide"
                  data-testid="display-column-line-select"
                  value={settings.columnLine === null ? "" : String(settings.columnLine)}
                  onChange={(e) => {
                    const next = e.target.value === "" ? null : Number(e.target.value);
                    onChange({ columnLine: next });
                    onColumnLineChange?.(next);
                  }}
                  className="rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-xs"
                >
                  <option value="">Off</option>
                  <option value="80">80 chars</option>
                  <option value="100">100 chars</option>
                  <option value="120">120 chars</option>
                </select>
              </label>

              {/* Overview map threshold */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">Overview map min lines</span>
                <select
                  aria-label="Overview map min lines"
                  data-testid="display-minimap-threshold-select"
                  value={String(settings.minimapThreshold)}
                  onChange={(e) => onChange({ minimapThreshold: Number(e.target.value) })}
                  className="rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-xs"
                >
                  <option value="0">Always show</option>
                  <option value="50">50+ lines</option>
                  <option value="200">200+ lines (default)</option>
                  <option value="1000">1,000+ lines</option>
                </select>
              </label>

              <div className="border-t border-tc-border pt-2 space-y-1.5">
                <label className="flex items-center justify-between gap-2">
                  <span>Show line numbers</span>
                  <input
                    type="checkbox"
                    aria-label="Show line numbers"
                    data-testid="display-line-numbers-toggle"
                    checked={settings.showLineNumbers}
                    onChange={(e) => onChange({ showLineNumbers: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>Show moved block markers</span>
                  <input
                    type="checkbox"
                    aria-label="Show moved block markers"
                    data-testid="display-show-moved-toggle"
                    checked={settings.showMoved}
                    onChange={(e) => onChange({ showMoved: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>Dim inactive pane</span>
                  <input
                    type="checkbox"
                    aria-label="Dim inactive pane"
                    data-testid="display-dim-inactive-toggle"
                    checked={settings.dimInactivePane}
                    onChange={(e) => onChange({ dimInactivePane: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>Crosshatch beyond EOF</span>
                  <input
                    type="checkbox"
                    aria-label="Crosshatch beyond EOF"
                    data-testid="display-crosshatch-toggle"
                    checked={settings.crosshatchBeyondEof}
                    onChange={(e) => onChange({ crosshatchBeyondEof: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>Independent H-scroll (over-under)</span>
                  <input
                    type="checkbox"
                    aria-label="Independent horizontal scroll in over-under mode"
                    data-testid="display-independent-hscroll-toggle"
                    checked={settings.independentHScroll}
                    onChange={(e) => onChange({ independentHScroll: e.target.checked })}
                  />
                </label>
              </div>

              {onSaveAsDefault && (
                <div className="border-t border-tc-border pt-2 flex justify-end">
                  <button
                    type="button"
                    data-testid="display-save-defaults-btn"
                    onClick={onSaveAsDefault}
                    className="toolbar-btn rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs font-medium text-tc-text hover:border-tc-blue hover:text-tc-blue"
                  >
                    Save as app defaults
                  </button>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
