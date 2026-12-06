import { useEffect, useRef, useState } from "react";
import { useT, type MessageKey } from "@/lib/i18n";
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

const VISIBILITY_OPTIONS: ReadonlyArray<{ value: DiffVisibility; label: MessageKey }> = [
  { value: "all", label: "text.display.visibilityAll" },
  { value: "differences", label: "text.display.visibilityDifferences" },
  { value: "context", label: "text.display.visibilityContext" },
  { value: "same", label: "text.display.visibilitySame" },
  { value: "none", label: "text.display.visibilityNone" },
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
  const tr = useT();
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
        aria-label={tr("text.display.visibilityMode")}
        title={tr("text.display.visibilityMode")}
        data-testid="visibility-mode-select"
        disabled={disabled}
        value={settings.visibility}
        onChange={(e) => onChange({ visibility: e.target.value as DiffVisibility })}
        className="rounded-md border border-tc-border bg-tc-bg px-1.5 py-1 text-xs text-tc-text disabled:opacity-40"
      >
        {VISIBILITY_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {tr(opt.label)}
          </option>
        ))}
      </select>

      {showContextInput && (
        <label className="flex items-center gap-1 text-xs text-tc-text-muted" title={tr("text.display.contextLinesTitle")}>
          <span className="sr-only">{tr("text.display.contextLines")}</span>
          <input
            type="number"
            min={0}
            max={50}
            aria-label={tr("text.display.contextLines")}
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
            ? tr("text.display.switchToOverUnder")
            : tr("text.display.switchToSideBySide", { auto: autoNarrowLayout ? "yes" : "no" })
        }
        aria-label={tr("text.display.layoutLabel", {
          layout: effectiveLayout === "over-under" ? tr("text.display.overUnder") : tr("text.display.sideBySide"),
        })}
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
        {effectiveLayout === "over-under" ? tr("text.display.overUnder") : tr("text.display.sideBySide")}
      </button>

      <button
        type="button"
        title={tr("text.display.whitespaceTitle")}
        aria-label={tr("text.display.whitespaceLabel")}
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
        title={tr("text.display.detailsTitle")}
        aria-label={tr("text.display.detailsLabel")}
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
        {tr("text.display.details")}
      </button>

      <button
        ref={triggerRef}
        type="button"
        title={tr("text.display.settingsTitle")}
        aria-label={tr("text.display.settingsLabel")}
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
        {tr("text.display.display")}
      </button>

      {open &&
        popoverPos &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={tr("text.display.settingsLabel")}
            data-testid="display-settings-popover"
            style={{ position: "fixed", top: popoverPos.top, left: popoverPos.left }}
            className="z-50 w-[320px] max-h-[80vh] overflow-y-auto rounded-lg border border-tc-border bg-tc-panel p-3 text-xs text-tc-text shadow-xl"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold">{tr("text.display.heading")}</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  title={tr("text.display.resetTitle")}
                  aria-label={tr("text.display.resetLabel")}
                  data-testid="display-reset-btn"
                  onClick={() => onChange({ ...DEFAULT_TEXT_DISPLAY_SETTINGS, layoutPinned: false })}
                  className="rounded p-0.5 text-tc-text-muted hover:text-tc-text"
                >
                  <RotateCcw size={13} />
                </button>
                <button
                  type="button"
                  aria-label={tr("text.display.close")}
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
                <span className="text-tc-text-muted">{tr("text.display.fontFamily")}</span>
                <select
                  aria-label={tr("text.display.fontFamily")}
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
                <span className="text-tc-text-muted">{tr("text.display.fontSizeValue", { size: settings.fontSize })}</span>
                <input
                  type="range"
                  min={10}
                  max={24}
                  step={1}
                  aria-label={tr("text.display.fontSize")}
                  data-testid="display-font-size-slider"
                  value={settings.fontSize}
                  onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
                  className="w-32"
                />
              </label>

              {/* Zoom 50-200% */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">{tr("text.display.zoomValue", { zoom: settings.zoom })}</span>
                <input
                  type="range"
                  min={50}
                  max={200}
                  step={10}
                  aria-label={tr("text.display.zoom")}
                  data-testid="display-zoom-slider"
                  value={settings.zoom}
                  onChange={(e) => onChange({ zoom: Number(e.target.value) })}
                  className="w-32"
                />
              </label>

              {/* Extra line spacing 0-8 px */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">
                  {tr("text.display.lineSpacingValue", { spacing: settings.extraLineSpacing })}
                </span>
                <input
                  type="range"
                  min={0}
                  max={8}
                  step={1}
                  aria-label={tr("text.display.lineSpacing")}
                  data-testid="display-line-spacing-slider"
                  value={settings.extraLineSpacing}
                  onChange={(e) => onChange({ extraLineSpacing: Number(e.target.value) })}
                  className="w-32"
                />
              </label>

              {/* Column line (persisted per format) */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">
                  {formatLabel
                    ? tr("text.display.columnGuideFor", { format: formatLabel })
                    : tr("text.display.columnGuide")}
                </span>
                <select
                  aria-label={tr("text.display.columnGuide")}
                  data-testid="display-column-line-select"
                  value={settings.columnLine === null ? "" : String(settings.columnLine)}
                  onChange={(e) => {
                    const next = e.target.value === "" ? null : Number(e.target.value);
                    onChange({ columnLine: next });
                    onColumnLineChange?.(next);
                  }}
                  className="rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-xs"
                >
                  <option value="">{tr("text.display.off")}</option>
                  <option value="80">{tr("text.display.chars", { count: 80 })}</option>
                  <option value="100">{tr("text.display.chars", { count: 100 })}</option>
                  <option value="120">{tr("text.display.chars", { count: 120 })}</option>
                </select>
              </label>

              {/* Overview map threshold */}
              <label className="flex items-center justify-between gap-2">
                <span className="text-tc-text-muted">{tr("text.display.minimapMin")}</span>
                <select
                  aria-label={tr("text.display.minimapMin")}
                  data-testid="display-minimap-threshold-select"
                  value={String(settings.minimapThreshold)}
                  onChange={(e) => onChange({ minimapThreshold: Number(e.target.value) })}
                  className="rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-xs"
                >
                  <option value="0">{tr("text.display.minimapAlways")}</option>
                  <option value="50">{tr("text.display.minimapLines", { count: 50 })}</option>
                  <option value="200">{tr("text.display.minimapLinesDefault", { count: 200 })}</option>
                  <option value="1000">{tr("text.display.minimapLines", { count: 1000 })}</option>
                </select>
              </label>

              <div className="border-t border-tc-border pt-2 space-y-1.5">
                <label className="flex items-center justify-between gap-2">
                  <span>{tr("text.display.lineNumbers")}</span>
                  <input
                    type="checkbox"
                    aria-label={tr("text.display.lineNumbers")}
                    data-testid="display-line-numbers-toggle"
                    checked={settings.showLineNumbers}
                    onChange={(e) => onChange({ showLineNumbers: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>{tr("text.display.movedMarkers")}</span>
                  <input
                    type="checkbox"
                    aria-label={tr("text.display.movedMarkers")}
                    data-testid="display-show-moved-toggle"
                    checked={settings.showMoved}
                    onChange={(e) => onChange({ showMoved: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>{tr("text.display.dimInactive")}</span>
                  <input
                    type="checkbox"
                    aria-label={tr("text.display.dimInactive")}
                    data-testid="display-dim-inactive-toggle"
                    checked={settings.dimInactivePane}
                    onChange={(e) => onChange({ dimInactivePane: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>{tr("text.display.crosshatch")}</span>
                  <input
                    type="checkbox"
                    aria-label={tr("text.display.crosshatch")}
                    data-testid="display-crosshatch-toggle"
                    checked={settings.crosshatchBeyondEof}
                    onChange={(e) => onChange({ crosshatchBeyondEof: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>{tr("text.display.independentHScroll")}</span>
                  <input
                    type="checkbox"
                    aria-label={tr("text.display.independentHScrollLabel")}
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
                    {tr("text.display.saveDefaults")}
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
