import { useState, useRef, useEffect } from "react";
import { t, useT } from "@/lib/i18n";
import { clsx } from "clsx";
import { AlertTriangle, FileCode2, FileOutput, SlidersHorizontal } from "lucide-react";
import {
  SUPPORTED_ENCODINGS,
  formatEncodingLabel,
  type BomPolicy,
  type EncodingConfidence,
  type LineEnding,
} from "@/lib/text";

export interface SideDocumentState {
  encoding: string;
  bom: boolean;
  confidence: EncodingConfidence;
  lineEnding: LineEnding;
  mixedLineEndings: boolean;
  lineEndingCounts: Record<LineEnding, number>;
  finalNewline: boolean;
  convertedFrom?: string;
  extractorId?: string;
  conversionWarnings?: string[];
}

export interface SavePolicySettings {
  bomPolicy: BomPolicy;
  trimTrailingWhitespace: boolean;
  ensureFinalNewline: boolean | "preserve";
  normalizeLineEndings: boolean;
}

export const DEFAULT_SAVE_POLICY: SavePolicySettings = {
  bomPolicy: "preserve",
  trimTrailingWhitespace: false,
  ensureFinalNewline: "preserve",
  normalizeLineEndings: true,
};

export type TextTransformAction =
  | { kind: "eol"; to: LineEnding }
  | { kind: "trim-trailing" }
  | { kind: "tabs-to-spaces" }
  | { kind: "spaces-to-tabs" }
  | { kind: "ensure-final-newline"; present: boolean };

export interface EncodingControlsProps {
  leftDocState: SideDocumentState;
  rightDocState: SideDocumentState;
  leftEncodingOverride: string;
  rightEncodingOverride: string;
  onChangeLeftEncoding: (encoding: string) => void;
  onChangeRightEncoding: (encoding: string) => void;
  compareLineEndings: boolean;
  onToggleCompareLineEndings: () => void;
  savePolicy: SavePolicySettings;
  onChangeSavePolicy: (patch: Partial<SavePolicySettings>) => void;
  onRequestTransform: (side: "left" | "right", action: TextTransformAction) => void;
  onSaveAsText?: (side: "left" | "right") => void;
  readOnly?: boolean;
  disabled?: boolean;
}

function eolShort(eol: LineEnding, mixed: boolean): string {
  const base = eol === "\r\n" ? "CRLF" : eol === "\r" ? "CR" : "LF";
  return mixed ? t("text.encoding.mixed", { eol: base }) : base;
}

export function EncodingControls({
  leftDocState,
  rightDocState,
  leftEncodingOverride,
  rightEncodingOverride,
  onChangeLeftEncoding,
  onChangeRightEncoding,
  compareLineEndings,
  onToggleCompareLineEndings,
  savePolicy,
  onChangeSavePolicy,
  onRequestTransform,
  onSaveAsText,
  readOnly,
  disabled,
}: EncodingControlsProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [transformSide, setTransformSide] = useState<"left" | "right">("left");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const anyMixed = leftDocState.mixedLineEndings || rightDocState.mixedLineEndings;
  const anyConverted = Boolean(leftDocState.convertedFrom || rightDocState.convertedFrom);
  const targetConverted =
    transformSide === "left"
      ? Boolean(leftDocState.convertedFrom)
      : Boolean(rightDocState.convertedFrom);

  const triggerLabel = `${formatEncodingLabel(leftDocState.encoding, leftDocState.bom)} · ${eolShort(leftDocState.lineEnding, leftDocState.mixedLineEndings)}`;

  return (
    <div ref={containerRef} className="relative inline-flex items-center gap-1">
      <button
        type="button"
        disabled={disabled}
        data-testid="encoding-controls-btn"
        title={tr("text.encoding.buttonTitle")}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "toolbar-btn inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          open
            ? "bg-tc-blue/15 text-tc-blue"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "opacity-40 cursor-not-allowed"
        )}
      >
        <FileCode2 size={14} />
        <span className="max-w-[140px] truncate">{triggerLabel}</span>
        {anyMixed && (
          <AlertTriangle
            size={12}
            data-testid="mixed-eol-badge"
            className="text-amber-500 shrink-0"
            aria-label={tr("text.encoding.mixedDetected")}
          />
        )}
      </button>

      {anyConverted && (
        <span
          data-testid="converted-document-badge"
          className="inline-flex items-center gap-1 rounded bg-tc-blue/15 px-1.5 py-0.5 text-[11px] font-medium text-tc-blue"
          title={tr("text.encoding.convertedTitle")}
        >
          {tr("text.encoding.convertedFrom", {
            format: leftDocState.convertedFrom ?? rightDocState.convertedFrom ?? "",
          })}
        </span>
      )}

      {open && (
        <div
          role="dialog"
          aria-label={tr("text.encoding.dialogLabel")}
          data-testid="encoding-controls-popover"
          className="absolute right-0 top-full z-40 mt-1 w-80 rounded-lg border border-tc-border bg-tc-panel p-3 text-xs text-tc-text shadow-lg space-y-3"
        >
          {/* Per-session encoding override */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
              <SlidersHorizontal size={11} /> {tr("text.encoding.sessionOverride")}
            </div>
            {(
              [
                {
                  side: "left" as const,
                  label: tr("text.encoding.left"),
                  state: leftDocState,
                  value: leftEncodingOverride,
                  onChange: onChangeLeftEncoding,
                },
                {
                  side: "right" as const,
                  label: tr("text.encoding.right"),
                  state: rightDocState,
                  value: rightEncodingOverride,
                  onChange: onChangeRightEncoding,
                },
              ] as const
            ).map((item) => (
              <div key={item.side} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={`enc-select-${item.side}`} className="font-medium">
                    {tr("text.encoding.sideLabel", { side: item.label })}
                  </label>
                  <span
                    data-testid={`encoding-detected-${item.side}`}
                    className="text-[11px] text-tc-text-muted"
                  >
                    {formatEncodingLabel(item.state.encoding, item.state.bom, item.state.confidence)}
                  </span>
                </div>
                <select
                  id={`enc-select-${item.side}`}
                  data-testid={`encoding-select-${item.side}`}
                  value={item.value || "auto"}
                  disabled={Boolean(item.state.convertedFrom)}
                  onChange={(e) => item.onChange(e.target.value === "auto" ? "" : e.target.value)}
                  className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text disabled:opacity-50"
                >
                  <option value="auto">
                    {tr("text.encoding.auto", {
                      encoding: formatEncodingLabel(item.state.encoding, item.state.bom),
                    })}
                  </option>
                  {SUPPORTED_ENCODINGS.map((enc) => (
                    <option key={enc.id} value={enc.id}>
                      {enc.label}
                    </option>
                  ))}
                </select>
                {item.state.mixedLineEndings && (
                  <div
                    data-testid={`mixed-eol-warning-${item.side}`}
                    className="flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400"
                  >
                    <AlertTriangle size={11} />
                    <span>
                      {tr("text.encoding.mixedCounts", {
                        lf: item.state.lineEndingCounts["\n"],
                        crlf: item.state.lineEndingCounts["\r\n"],
                        cr: item.state.lineEndingCounts["\r"],
                      })}
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>

          <hr className="border-tc-border" />

          {/* Line ending comparison rule & Save policies */}
          <div className="space-y-1.5">
            <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
              {tr("text.encoding.savePolicy")}
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="compare-line-endings-toggle"
                checked={compareLineEndings}
                onChange={onToggleCompareLineEndings}
              />
              <span>{tr("text.encoding.compareEol")}</span>
            </label>
            <div className="flex items-center justify-between gap-2">
              <span>{tr("text.encoding.bomOnSave")}</span>
              <select
                data-testid="bom-policy-select"
                value={savePolicy.bomPolicy}
                onChange={(e) =>
                  onChangeSavePolicy({ bomPolicy: e.target.value as BomPolicy })
                }
                className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs"
              >
                <option value="preserve">{tr("text.encoding.bomPreserve")}</option>
                <option value="strip">{tr("text.encoding.bomStrip")}</option>
                <option value="add">{tr("text.encoding.bomAdd")}</option>
              </select>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="save-trim-trailing-toggle"
                checked={savePolicy.trimTrailingWhitespace}
                onChange={(e) =>
                  onChangeSavePolicy({ trimTrailingWhitespace: e.target.checked })
                }
              />
              <span>{tr("text.encoding.trimOnSave")}</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="save-ensure-newline-toggle"
                checked={savePolicy.ensureFinalNewline === true}
                onChange={(e) =>
                  onChangeSavePolicy({
                    ensureFinalNewline: e.target.checked ? true : "preserve",
                  })
                }
              />
              <span>{tr("text.encoding.finalNewlineOnSave")}</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="save-normalize-eol-toggle"
                checked={savePolicy.normalizeLineEndings}
                onChange={(e) =>
                  onChangeSavePolicy({ normalizeLineEndings: e.target.checked })
                }
              />
              <span>{tr("text.encoding.normalizeOnSave")}</span>
            </label>
          </div>

          <hr className="border-tc-border" />

          {/* Whole-file text transforms (undoable with diff preview) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                {tr("text.encoding.transforms")}
              </span>
              <div className="inline-flex rounded border border-tc-border overflow-hidden text-[11px]">
                <button
                  type="button"
                  data-testid="transform-target-left"
                  onClick={() => setTransformSide("left")}
                  className={clsx(
                    "px-2 py-0.5",
                    transformSide === "left"
                      ? "bg-tc-blue/15 text-tc-blue font-medium"
                      : "text-tc-text-muted"
                  )}
                >
                  {tr("text.encoding.left")}
                </button>
                <button
                  type="button"
                  data-testid="transform-target-right"
                  onClick={() => setTransformSide("right")}
                  className={clsx(
                    "px-2 py-0.5 border-l border-tc-border",
                    transformSide === "right"
                      ? "bg-tc-blue/15 text-tc-blue font-medium"
                      : "text-tc-text-muted"
                  )}
                >
                  {tr("text.encoding.right")}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1">
              {(
                [
                  { id: "eol-lf", label: tr("text.encoding.toLf"), action: { kind: "eol", to: "\n" } },
                  { id: "eol-crlf", label: tr("text.encoding.toCrlf"), action: { kind: "eol", to: "\r\n" } },
                  { id: "eol-cr", label: tr("text.encoding.toCr"), action: { kind: "eol", to: "\r" } },
                  { id: "trim", label: tr("text.encoding.trim"), action: { kind: "trim-trailing" } },
                  { id: "tabs-to-spaces", label: tr("text.encoding.tabsToSpaces"), action: { kind: "tabs-to-spaces" } },
                  { id: "spaces-to-tabs", label: tr("text.encoding.spacesToTabs"), action: { kind: "spaces-to-tabs" } },
                  {
                    id: "ensure-nl",
                    label: tr("text.encoding.addFinalNewline"),
                    action: { kind: "ensure-final-newline", present: true },
                  },
                  {
                    id: "strip-nl",
                    label: tr("text.encoding.stripFinalNewline"),
                    action: { kind: "ensure-final-newline", present: false },
                  },
                ] as Array<{ id: string; label: string; action: TextTransformAction }>
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`transform-${item.id}`}
                  disabled={Boolean(readOnly || targetConverted)}
                  onClick={() => {
                    setOpen(false);
                    onRequestTransform(transformSide, item.action);
                  }}
                  className="rounded border border-tc-border px-2 py-1 text-left text-[11px] hover:bg-tc-bg disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {anyConverted && onSaveAsText && (
            <>
              <hr className="border-tc-border" />
              <div className="space-y-1.5">
                <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                  {tr("text.encoding.convertedHeading")}
                </div>
                <div className="flex gap-1.5">
                  {leftDocState.convertedFrom && (
                    <button
                      type="button"
                      data-testid="save-as-text-left"
                      onClick={() => {
                        setOpen(false);
                        onSaveAsText("left");
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-tc-border bg-tc-bg px-2 py-1 text-[11px] font-medium hover:border-tc-blue"
                    >
                      <FileOutput size={12} /> {tr("text.encoding.saveLeftAsText")}
                    </button>
                  )}
                  {rightDocState.convertedFrom && (
                    <button
                      type="button"
                      data-testid="save-as-text-right"
                      onClick={() => {
                        setOpen(false);
                        onSaveAsText("right");
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-tc-border bg-tc-bg px-2 py-1 text-[11px] font-medium hover:border-tc-blue"
                    >
                      <FileOutput size={12} /> {tr("text.encoding.saveRightAsText")}
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
