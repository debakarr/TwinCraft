import { useMemo, useState } from "react";
import { useT } from "@/lib/i18n";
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
  const tr = useT();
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
    { id: "text", label: tr("text.details.tabText") },
    { id: "hex", label: tr("text.details.tabHex") },
    { id: "alignment", label: tr("text.details.tabAlignment") },
    { id: "file", label: tr("text.details.tabFile") },
    { id: "preview", label: tr("text.details.tabPreview"), disabled: !previewable },
    { id: "structure", label: tr("text.details.tabStructure"), disabled: !structureAvailable },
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
      aria-label={tr("text.details.panel")}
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
          aria-label={tr("text.details.tabs")}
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
                      ? tr("text.details.structureUnavailable")
                      : tr("text.details.previewUnavailable")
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
            title={dock === "bottom" ? tr("text.details.dockRight") : tr("text.details.dockBottom")}
            aria-label={dock === "bottom" ? tr("text.details.dockRight") : tr("text.details.dockBottom")}
            data-testid="details-dock-toggle"
            onClick={() => onChangeDock(dock === "bottom" ? "right" : "bottom")}
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            {dock === "bottom" ? <PanelRight size={13} /> : <PanelBottom size={13} />}
          </button>
          <button
            type="button"
            title={tr("text.details.close")}
            aria-label={tr("text.details.close")}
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
                {tr("text.details.cursorFormat")}
              </div>
              <div>
                {tr("text.details.side")} <span className="font-mono font-medium">{textDetails.activeSide}</span>
              </div>
              <div data-testid="details-cursor-pos">
                {tr("text.details.cursor", {
                  line: String(textDetails.line ?? "—"),
                  column: String(textDetails.column ?? "—"),
                })}
                {textDetails.selectionLength > 0
                  ? tr("text.details.selected", { count: textDetails.selectionLength })
                  : ""}
              </div>
              <div>
                {tr("text.details.format")} <span className="font-medium">{textDetails.formatLabel}</span>{" "}
                <span className="text-tc-text-muted font-mono">({textDetails.formatId})</span>
              </div>
              <div className="pt-1 text-tc-text-muted">
                {tr("text.details.rules", { rules: textDetails.rulesSummary.join(" · ") })}
              </div>
            </div>

            <div className="space-y-1">
              <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                {tr("text.details.leftFile")}
              </div>
              <div>
                {tr("text.details.counts", {
                  lines: textDetails.left.lines,
                  words: textDetails.left.words,
                  chars: textDetails.left.chars,
                })}
              </div>
              <div>
                {tr("text.details.size", { size: formatBytes(textDetails.left.bytes) })} ·{" "}
                {tr("text.details.encoding")}{" "}
                <span data-testid="details-left-encoding">{textDetails.left.encoding}</span>
              </div>
              <div>
                {tr("text.details.lineEndings")}{" "}
                <span data-testid="details-left-eol" className="font-mono">
                  {textDetails.left.lineEndings}
                </span>{" "}
                ·{" "}
                {tr("text.details.trailingNewline", {
                  value: textDetails.left.trailingNewline ? "yes" : "no",
                })}
              </div>
            </div>

            <div className="space-y-1">
              <div className="font-semibold text-tc-text-muted uppercase tracking-wide text-[10px]">
                {tr("text.details.rightFile")}
              </div>
              <div>
                {tr("text.details.counts", {
                  lines: textDetails.right.lines,
                  words: textDetails.right.words,
                  chars: textDetails.right.chars,
                })}
              </div>
              <div>
                {tr("text.details.size", { size: formatBytes(textDetails.right.bytes) })} ·{" "}
                {tr("text.details.encoding")}{" "}
                <span data-testid="details-right-encoding">{textDetails.right.encoding}</span>
              </div>
              <div>
                {tr("text.details.lineEndings")}{" "}
                <span data-testid="details-right-eol" className="font-mono">
                  {textDetails.right.lineEndings}
                </span>{" "}
                ·{" "}
                {tr("text.details.trailingNewline", {
                  value: textDetails.right.trailingNewline ? "yes" : "no",
                })}
              </div>
            </div>
          </div>
        )}

        {activeTab === "hex" && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="font-mono text-[11px] space-y-0.5 overflow-x-auto">
              <div className="font-sans font-semibold text-tc-text-muted uppercase tracking-wide text-[10px] mb-1">
                {tr("text.details.bytesAtCursor", {
                  offset: hexDetails.cursorOffset.toString(16).padStart(4, "0"),
                  total: hexDetails.totalBytes,
                })}
              </div>
              {hexDetails.rows.length === 0 ? (
                <div className="text-tc-text-muted font-sans">{tr("text.details.noBytes")}</div>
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
                {tr("text.details.inspector", { offset: hexDetails.cursorOffset.toString(16).toUpperCase() })}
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
                {tr("text.details.linesPair", {
                  left: String(alignmentDetails.leftLineNo ?? "—"),
                  right: String(alignmentDetails.rightLineNo ?? "—"),
                })}
              </span>
              {alignmentDetails.similarity !== null && (
                <span data-testid="alignment-similarity">
                  {tr("text.details.similarity", { percent: Math.round(alignmentDetails.similarity * 100) })}
                </span>
              )}
              <span>
                {tr("text.details.algorithm")} <strong className="font-mono">{alignmentDetails.algorithmUsed}</strong>
                {alignmentDetails.algorithmRequested !== alignmentDetails.algorithmUsed
                  ? tr("text.details.requested", { algorithm: alignmentDetails.algorithmRequested })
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
              {tr("text.details.thresholds", {
                closeness: Math.round(alignmentDetails.closenessThreshold * 100),
                skew: alignmentDetails.skewTolerance,
              })}
              {alignmentDetails.degraded
                ? tr("text.details.degraded", { reason: alignmentDetails.degradedReason ?? "budget" })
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
                  {tr("text.details.sideFile", { side: label.toLowerCase() })}
                </div>
                <div className="truncate" title={info.path}>
                  {tr("text.details.path")} <span className="font-mono">{info.path}</span>
                </div>
                <div>
                  {tr("text.details.provider")} <span className="font-mono">{info.provider}</span> ·{" "}
                  {tr("text.details.readOnly", { value: info.readOnly ? "yes" : "no" })}
                </div>
                <div>
                  {tr("text.details.sizeModified", {
                    size: formatBytes(info.size),
                    modified: formatMtime(info.lastModified),
                  })}
                </div>
                <div>
                  {tr("text.details.encodingFormat", {
                    encoding: info.encoding,
                    format: info.formatLabel,
                    id: info.formatId,
                  })}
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
                    {tr("text.details.extractor", { format: info.convertedFrom })}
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
              Structure compare is available only for JSON, YAML and TOML files.
            </div>
          ))}

        {activeTab === "preview" && (
          <div className="flex h-full flex-col gap-2">
            {!previewable ? (
              <div className="text-tc-text-muted">
                {tr("text.details.previewOnly")}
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
                      {tr("text.pane.left")}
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
                      {tr("text.pane.right")}
                    </button>
                  </div>

                  <label className="flex items-center gap-1.5 text-xs text-tc-text-muted">
                    <input
                      type="checkbox"
                      data-testid="preview-allow-remote-toggle"
                      checked={allowRemoteResources}
                      onChange={(e) => setAllowRemoteResources(e.target.checked)}
                    />
                    <span>{tr("text.details.loadRemote")}</span>
                    {allowRemoteResources && (
                      <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400">
                        <ShieldAlert size={12} /> {tr("text.details.remoteEnabled")}
                      </span>
                    )}
                  </label>
                </div>

                <iframe
                  sandbox=""
                  srcDoc={previewSrcDoc}
                  title={tr("text.details.previewTitle", { kind: previewKind, side: previewSide })}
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
