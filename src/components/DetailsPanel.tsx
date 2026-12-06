import { useMemo, useState } from "react";
import { clsx } from "clsx";
import { PanelBottom, PanelRight, ShieldAlert, X } from "lucide-react";
import {
  buildPreviewSrcDoc,
  isPreviewableGrammar,
  type AlignmentDetailsData,
  type FileInfoData,
  type HexDetailsData,
  type TextDetailsData,
} from "@/lib/views";
import { structureLanguageFor } from "@/lib/structure";
import { StructurePanel } from "@/components/text/StructurePanel";

export type DetailsTabId = "text" | "hex" | "alignment" | "file" | "preview" | "structure";
export type DetailsDock = "bottom" | "right";

export interface DetailsPanelProps {
  open: boolean;
  dock: DetailsDock;
  onChangeDock: (dock: DetailsDock) => void;
  onClose: () => void;
  activeTab: DetailsTabId;
  onChangeTab: (tab: DetailsTabId) => void;
  textDetails: TextDetailsData;
  hexDetails: HexDetailsData;
  alignmentDetails: AlignmentDetailsData;
  leftFileInfo: FileInfoData;
  rightFileInfo: FileInfoData;
  grammarId?: string;
  leftDoc: string;
  rightDoc: string;
  dark: boolean;
  /** Jump the text panes to a line; enables click-to-locate in the Structure tab. */
  onJumpToLine?: (side: "left" | "right", line: number) => void;
  /** Optional externally persisted pixel height (bottom) or width (right). */
  size?: number;
}

function formatBytes(n: number | null): string {
  if (n === null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMtime(ts: number | null): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return "—";
  }
}

export function DetailsPanel({
  open,
  dock,
  onChangeDock,
  onClose,
  activeTab,
  onChangeTab,
  textDetails,
  hexDetails,
  alignmentDetails,
  leftFileInfo,
  rightFileInfo,
  grammarId,
  leftDoc,
  rightDoc,
  dark,
  size,
  onJumpToLine,
}: DetailsPanelProps) {
  const [previewSide, setPreviewSide] = useState<"left" | "right">("right");
  const [allowRemoteResources, setAllowRemoteResources] = useState(false);

  const previewable = isPreviewableGrammar(grammarId);
  const previewKind: "markup" | "markdown" = grammarId === "markdown" ? "markdown" : "markup";

  const previewSrcDoc = useMemo(() => {
    if (!open || activeTab !== "preview" || !previewable) return "";
    const content = previewSide === "left" ? leftDoc : rightDoc;
    return buildPreviewSrcDoc(content, previewKind, {
      allowRemoteResources,
      dark,
    });
  }, [open, activeTab, previewable, previewSide, leftDoc, rightDoc, previewKind, allowRemoteResources, dark]);

  const leftLanguage = structureLanguageFor(leftFileInfo.path, grammarId);
  const rightLanguage = structureLanguageFor(rightFileInfo.path, grammarId);
  const structureAvailable = leftLanguage !== null && rightLanguage !== null;

  if (!open) return null;

  const tabs: Array<{ id: DetailsTabId; label: string; disabled?: boolean }> = [
    { id: "text", label: "Text details" },
    { id: "hex", label: "Hex details" },
    { id: "alignment", label: "Alignment" },
    { id: "file", label: "File info" },
    { id: "preview", label: "Preview", disabled: !previewable },
    { id: "structure", label: "Structure", disabled: !structureAvailable },
  ];

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const enabledTabs = tabs.filter((t) => !t.disabled);
    const cur = enabledTabs.findIndex((t) => t.id === activeTab);
    if (cur < 0) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      onChangeTab(enabledTabs[(cur + 1) % enabledTabs.length].id);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      onChangeTab(enabledTabs[(cur - 1 + enabledTabs.length) % enabledTabs.length].id);
    }
  };

  return (
    <section
      aria-label="Comparison details panel"
      data-testid="details-panel"
      data-dock={dock}
      style={
        size !== undefined
          ? dock === "bottom"
            ? { height: Math.round(size) }
            : { width: Math.round(size) }
          : undefined
      }
      className={clsx(
        "flex flex-col bg-tc-panel text-xs text-tc-text shrink-0 overflow-hidden",
        dock === "bottom"
          ? clsx("border-t border-tc-border w-full", size === undefined && "h-56")
          : clsx("border-l border-tc-border h-full", size === undefined && "w-96")
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-tc-border bg-tc-bg/60 px-2 py-1 shrink-0">
        <div
          role="tablist"
          aria-label="Details panel tabs"
          onKeyDown={handleTabKeyDown}
          className="flex items-center gap-0.5 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`details-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`details-tabpanel-${tab.id}`}
                data-testid={`details-tab-${tab.id}`}
                disabled={tab.disabled}
                title={
                  tab.disabled
                    ? tab.id === "structure"
                      ? "Structure compare is available for JSON and YAML files"
                      : "Preview is available for HTML, XML, and Markdown files"
                    : tab.label
                }
                onClick={() => onChangeTab(tab.id)}
                className={clsx(
                  "rounded px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors",
                  selected
                    ? "bg-tc-blue/15 text-tc-blue"
                    : "text-tc-text-muted hover:text-tc-text hover:bg-tc-panel",
                  tab.disabled && "opacity-40 cursor-not-allowed"
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            title={dock === "bottom" ? "Dock details to right" : "Dock details to bottom"}
            aria-label={dock === "bottom" ? "Dock details to right" : "Dock details to bottom"}
            data-testid="details-dock-toggle"
            onClick={() => onChangeDock(dock === "bottom" ? "right" : "bottom")}
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            {dock === "bottom" ? <PanelRight size={13} /> : <PanelBottom size={13} />}
          </button>
          <button
            type="button"
            title="Close details panel"
            aria-label="Close details panel"
            data-testid="details-close-btn"
            onClick={onClose}
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div
        role="tabpanel"
        id={`details-tabpanel-${activeTab}`}
        aria-labelledby={`details-tab-${activeTab}`}
        data-testid={`details-content-${activeTab}`}
        className="flex-1 min-h-0 overflow-auto p-3"
      >
        {activeTab === "text" && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                Cursor &amp; Format
              </div>
              <div>
                Side: <span className="font-mono font-medium">{textDetails.activeSide}</span>
              </div>
              <div data-testid="details-cursor-pos">
                Line {textDetails.line ?? "—"}, Col {textDetails.column ?? "—"}
                {textDetails.selectionLength > 0 ? ` (${textDetails.selectionLength} selected)` : ""}
              </div>
              <div>
                Format: <span className="font-medium">{textDetails.formatLabel}</span>{" "}
                <span className="text-tc-text-muted font-mono">({textDetails.formatId})</span>
              </div>
              <div className="pt-1 text-tc-text-muted">
                Rules: {textDetails.rulesSummary.join(" · ")}
              </div>
            </div>

            <div className="space-y-1">
              <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                Left File
              </div>
              <div>
                {textDetails.left.lines} lines · {textDetails.left.words} words ·{" "}
                {textDetails.left.chars} chars
              </div>
              <div>
                Size: {formatBytes(textDetails.left.bytes)} · Encoding:{" "}
                <span data-testid="details-left-encoding">{textDetails.left.encoding}</span>
              </div>
              <div>
                Line endings:{" "}
                <span data-testid="details-left-eol" className="font-mono">
                  {textDetails.left.lineEndings}
                </span>{" "}
                · Trailing newline: {textDetails.left.trailingNewline ? "Yes" : "No"}
              </div>
            </div>

            <div className="space-y-1">
              <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                Right File
              </div>
              <div>
                {textDetails.right.lines} lines · {textDetails.right.words} words ·{" "}
                {textDetails.right.chars} chars
              </div>
              <div>
                Size: {formatBytes(textDetails.right.bytes)} · Encoding:{" "}
                <span data-testid="details-right-encoding">{textDetails.right.encoding}</span>
              </div>
              <div>
                Line endings:{" "}
                <span data-testid="details-right-eol" className="font-mono">
                  {textDetails.right.lineEndings}
                </span>{" "}
                · Trailing newline: {textDetails.right.trailingNewline ? "Yes" : "No"}
              </div>
            </div>
          </div>
        )}

        {activeTab === "hex" && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="font-mono text-[11px] space-y-0.5 overflow-x-auto">
              <div className="font-sans font-semibold text-tc-text-muted uppercase tracking-wide text-[10px] mb-1">
                Bytes at cursor (offset 0x{hexDetails.cursorOffset.toString(16).padStart(4, "0")} /{" "}
                {hexDetails.totalBytes} B)
              </div>
              {hexDetails.rows.length === 0 ? (
                <div className="text-tc-text-muted font-sans">No bytes available</div>
              ) : (
                hexDetails.rows.map((r) => (
                  <div key={r.offset} className="flex gap-3 whitespace-pre">
                    <span className="text-tc-text-muted">
                      {r.offset.toString(16).padStart(6, "0")}
                    </span>
                    <span>{r.hex.join(" ").padEnd(47, " ")}</span>
                    <span className="text-tc-blue">{r.ascii}</span>
                  </div>
                ))
              )}
            </div>
            <div className="space-y-1">
              <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                Inspector (at byte 0x{hexDetails.cursorOffset.toString(16).toUpperCase()})
              </div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-[11px]">
                <span>uint8: {hexDetails.uint8 ?? "—"}</span>
                <span>int8: {hexDetails.int8 ?? "—"}</span>
                <span>uint16 LE: {hexDetails.uint16LE ?? "—"}</span>
                <span>uint16 BE: {hexDetails.uint16BE ?? "—"}</span>
                <span>uint32 LE: {hexDetails.uint32LE ?? "—"}</span>
                <span>uint32 BE: {hexDetails.uint32BE ?? "—"}</span>
                <span>float32 LE: {hexDetails.float32LE ?? "—"}</span>
              </div>
            </div>
          </div>
        )}

        {activeTab === "alignment" && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              <span className="rounded bg-tc-blue/10 px-2 py-0.5 font-medium text-tc-blue capitalize">
                {alignmentDetails.status}
              </span>
              <span>
                Lines: L{alignmentDetails.leftLineNo ?? "—"} ↔ R{alignmentDetails.rightLineNo ?? "—"}
              </span>
              {alignmentDetails.similarity !== null && (
                <span data-testid="alignment-similarity">
                  Similarity: {Math.round(alignmentDetails.similarity * 100)}%
                </span>
              )}
              <span>
                Algorithm: <strong className="font-mono">{alignmentDetails.algorithmUsed}</strong>
                {alignmentDetails.algorithmRequested !== alignmentDetails.algorithmUsed
                  ? ` (requested ${alignmentDetails.algorithmRequested})`
                  : ""}
              </span>
              {alignmentDetails.elapsedMs !== null && (
                <span className="text-tc-text-muted">{alignmentDetails.elapsedMs} ms</span>
              )}
            </div>
            <p data-testid="alignment-reason" className="text-tc-text">
              {alignmentDetails.reason}
            </p>
            <div className="text-tc-text-muted">
              Closeness threshold: {Math.round(alignmentDetails.closenessThreshold * 100)}% · Skew
              tolerance: {alignmentDetails.skewTolerance} lines
              {alignmentDetails.degraded
                ? ` · Degraded (${alignmentDetails.degradedReason ?? "budget"})`
                : ""}
            </div>
          </div>
        )}

        {activeTab === "file" && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {(
              [
                { label: "Left", info: leftFileInfo },
                { label: "Right", info: rightFileInfo },
              ] as const
            ).map(({ label, info }) => (
              <div key={label} className="space-y-1">
                <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                  {label} File
                </div>
                <div className="truncate" title={info.path}>
                  Path: <span className="font-mono">{info.path}</span>
                </div>
                <div>
                  Provider: <span className="font-mono">{info.provider}</span> · Read-only:{" "}
                  {info.readOnly ? "Yes" : "No"}
                </div>
                <div>
                  Size: {formatBytes(info.size)} · Modified: {formatMtime(info.lastModified)}
                </div>
                <div>
                  Encoding: {info.encoding} · Format: {info.formatLabel} ({info.formatId})
                </div>
                {info.encodingDifferenceNote && (
                  <div
                    data-testid={`file-info-encoding-diff-${label.toLowerCase()}`}
                    className="text-amber-600 dark:text-amber-400"
                  >
                    {info.encodingDifferenceNote}
                  </div>
                )}
                {info.convertedFrom && (
                  <div
                    data-testid={`file-info-converted-${label.toLowerCase()}`}
                    className="text-tc-blue font-medium"
                  >
                    Extractor: Converted from {info.convertedFrom} (read-only)
                  </div>
                )}
                {info.conversionWarnings && info.conversionWarnings.length > 0 && (
                  <ul
                    data-testid={`file-info-warnings-${label.toLowerCase()}`}
                    className="list-disc pl-4 text-amber-600 dark:text-amber-400"
                  >
                    {info.conversionWarnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}

        {activeTab === "structure" &&
          (structureAvailable ? (
            <StructurePanel
              leftDoc={leftDoc}
              rightDoc={rightDoc}
              leftLanguage={leftLanguage}
              rightLanguage={rightLanguage}
              onJumpToLine={onJumpToLine}
            />
          ) : (
            <div className="text-tc-text-muted">
              Structure compare is available only for JSON and YAML files.
            </div>
          ))}

        {activeTab === "preview" && (
          <div className="flex h-full flex-col gap-2">
            {!previewable ? (
              <div className="text-tc-text-muted">
                Markup preview is available only for HTML, XML, and Markdown files.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      data-testid="preview-side-left"
                      onClick={() => setPreviewSide("left")}
                      className={clsx(
                        "rounded px-2 py-0.5 text-xs border",
                        previewSide === "left"
                          ? "border-tc-blue bg-tc-blue/10 text-tc-blue font-medium"
                          : "border-tc-border text-tc-text-muted"
                      )}
                    >
                      Left
                    </button>
                    <button
                      type="button"
                      data-testid="preview-side-right"
                      onClick={() => setPreviewSide("right")}
                      className={clsx(
                        "rounded px-2 py-0.5 text-xs border",
                        previewSide === "right"
                          ? "border-tc-blue bg-tc-blue/10 text-tc-blue font-medium"
                          : "border-tc-border text-tc-text-muted"
                      )}
                    >
                      Right
                    </button>
                  </div>

                  <label className="flex items-center gap-1.5 text-xs text-tc-text-muted">
                    <input
                      type="checkbox"
                      data-testid="preview-allow-remote-toggle"
                      checked={allowRemoteResources}
                      onChange={(e) => setAllowRemoteResources(e.target.checked)}
                    />
                    <span>Load remote resources</span>
                    {allowRemoteResources && (
                      <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400">
                        <ShieldAlert size={12} /> Remote images/CSS enabled (scripts still blocked)
                      </span>
                    )}
                  </label>
                </div>

                <iframe
                  sandbox=""
                  srcDoc={previewSrcDoc}
                  title={`Sanitized ${previewKind} preview (${previewSide})`}
                  data-testid="markup-preview-iframe"
                  className="flex-1 w-full min-h-[120px] rounded border border-tc-border bg-white dark:bg-tc-bg"
                />
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
