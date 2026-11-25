import { useRef, useState } from "react";
import { clsx } from "clsx";
import { AlertTriangle, RefreshCw, Undo2 } from "lucide-react";
import { EditorPane, type EditorPaneHandle } from "@/components/editor";
import { VirtualRows, type MergeRow, type VirtualRowsHandle } from "@/components/virtual";
import type { Grammar } from "@/lib/compare";
import type { EditorSelection, SideDecorations, TextChange } from "@/lib/editor";
import type {
  MergeCounters,
  MergeLayoutPreset,
  QueueFilter,
  Resolution,
  SegmentReview,
  StaleCheckResult,
} from "@/lib/merge";
import type { MergeResult } from "@/types";
import { ConflictQueuePanel } from "./ConflictQueuePanel";
import { ReviewCardView } from "./ReviewCardView";

export interface MergeWorkspaceProps {
  result: MergeResult;
  rows: MergeRow[];
  maxPaneChars: number;
  queueItems: SegmentReview[];
  counters: MergeCounters;
  cursor: number;
  activeReview: SegmentReview | null;
  filter: QueueFilter;
  searchQuery: string;
  selectedIndices: number[];
  showQueue: boolean;
  queueDock: "left" | "right";
  layoutPreset: MergeLayoutPreset;
  showBase: boolean;
  wordWrap: boolean;
  fontSize: number;
  lineHeight: number;
  activeRow: number;
  readOnly: boolean;
  dirty: boolean;
  forceMarkers: boolean;
  staleInputs: StaleCheckResult;
  hasRestartBackup: boolean;
  outputDoc: string;
  outputDocKey: number;
  outputLineCount: number;
  outputDecorations: SideDecorations;
  tabWidth: number;
  activeGrammar?: Grammar;
  virtualRef: React.RefObject<VirtualRowsHandle | null>;
  outputEditorRef: React.RefObject<EditorPaneHandle | null>;
  renderMergeRow: (row: MergeRow, index: number, meta: { isActive: boolean }, hScrollLeft: number) => React.ReactNode;
  onActiveRowChange: (rowIndex: number) => void;
  onApproximateChange: (approx: boolean) => void;
  onFilterChange: (filter: QueueFilter) => void;
  onSearchChange: (q: string) => void;
  onSelectSegment: (segIdx: number, focusTarget?: boolean) => void;
  onToggleMultiSelect: (segIdx: number, shiftKey: boolean) => void;
  onClearSelection: () => void;
  onToggleReviewed: (segIdx: number) => void;
  onQuickResolve: (segIdx: number, resolution: Resolution) => void;
  onResolveChoice: (segIdx: number, choice: "left" | "right" | "base" | "both", bothOrder?: "left-right" | "right-left") => void;
  onEditSegmentOutput: (segIdx: number) => void;
  onResetSegment: (segIdx: number) => void;
  onNoteChange: (segIdx: number, note: string) => void;
  onPrevInFilter: () => void;
  onNextInFilter: () => void;
  onRequestBulkResolve: (scope: "filter" | "selected" | "filter-unresolved", resolution: Resolution) => void;
  onBulkMarkReviewed: (scope: "filter" | "selected") => void;
  onRequestResetAll: () => void;
  onToggleQueueDock: () => void;
  onCloseQueue: () => void;
  onReloadStale: () => void;
  onRestoreRestartBackup: () => void;
  onOutputChange: (nextDoc: string, change?: TextChange) => void;
  onOutputSelectionChange: (sel: EditorSelection) => void;
  onOutputUndo: () => boolean;
  onOutputRedo: () => boolean;
  onSaveShortcut: () => void;
}

/**
 * Main merge workspace layout combining the self-contained conflict queue side panel,
 * layout presets (`four-pane`, `three-pane`, `focus-output`, `review`), synchronized
 * horizontal scrolling, stale-input recovery banner, and editable output pane.
 */
export function MergeWorkspace({
  result,
  rows,
  maxPaneChars,
  queueItems,
  counters,
  cursor,
  activeReview,
  filter,
  searchQuery,
  selectedIndices,
  showQueue,
  queueDock,
  layoutPreset,
  showBase,
  wordWrap,
  fontSize,
  lineHeight,
  activeRow,
  readOnly,
  dirty,
  forceMarkers,
  staleInputs,
  hasRestartBackup,
  outputDoc,
  outputDocKey,
  outputLineCount,
  outputDecorations,
  tabWidth,
  activeGrammar,
  virtualRef,
  outputEditorRef,
  renderMergeRow,
  onActiveRowChange,
  onApproximateChange,
  onFilterChange,
  onSearchChange,
  onSelectSegment,
  onToggleMultiSelect,
  onClearSelection,
  onToggleReviewed,
  onQuickResolve,
  onResolveChoice,
  onEditSegmentOutput,
  onResetSegment,
  onNoteChange,
  onPrevInFilter,
  onNextInFilter,
  onRequestBulkResolve,
  onBulkMarkReviewed,
  onRequestResetAll,
  onToggleQueueDock,
  onCloseQueue,
  onReloadStale,
  onRestoreRestartBackup,
  onOutputChange,
  onOutputSelectionChange,
  onOutputUndo,
  onOutputRedo,
  onSaveShortcut,
}: MergeWorkspaceProps) {
  const [hScrollLeft, setHScrollLeft] = useState(0);
  const hScrollRef = useRef<HTMLDivElement>(null);

  const showHScroll = !wordWrap && maxPaneChars > 40 && (layoutPreset === "four-pane" || layoutPreset === "three-pane");
  const estimatedContentWidth = Math.max(600, Math.round(maxPaneChars * fontSize * 0.62) + 80);

  const queuePanel = showQueue ? (
    <ConflictQueuePanel
      result={result}
      items={queueItems}
      counters={counters}
      cursor={cursor}
      filter={filter}
      searchQuery={searchQuery}
      selectedIndices={selectedIndices}
      dock={queueDock}
      readOnly={readOnly}
      onFilterChange={onFilterChange}
      onSearchChange={onSearchChange}
      onSelectSegment={onSelectSegment}
      onToggleMultiSelect={onToggleMultiSelect}
      onClearSelection={onClearSelection}
      onToggleReviewed={onToggleReviewed}
      onQuickResolve={onQuickResolve}
      onRequestBulkResolve={onRequestBulkResolve}
      onBulkMarkReviewed={onBulkMarkReviewed}
      onRequestResetAll={onRequestResetAll}
      onToggleDock={onToggleQueueDock}
      onClose={onCloseQueue}
    />
  ) : null;

  return (
    <div
      data-testid="merge-workspace"
      data-layout-preset={layoutPreset}
      className="flex h-full min-h-0 flex-col overflow-hidden"
    >
      {/* Stale / missing input banner */}
      {staleInputs.stale && (
        <div
          role="alert"
          data-testid="stale-input-banner"
          className="flex items-center justify-between gap-2 border-b border-amber-400/60 bg-amber-500/15 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200 shrink-0"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle size={14} className="shrink-0" />
            <span>
              Input changed on disk:{" "}
              {staleInputs.changed.map((c) => `${c.displayName} (${c.reason})`).join(", ")}. Saving is blocked until reloaded.
            </span>
          </span>
          <button
            type="button"
            data-testid="reload-stale-btn"
            onClick={onReloadStale}
            className="inline-flex items-center gap-1 rounded border border-amber-500/60 bg-amber-500/20 px-2 py-0.5 font-medium hover:bg-amber-500/30"
          >
            <RefreshCw size={12} /> Reload & Recompare
          </button>
        </div>
      )}

      {/* One-step restart recovery banner */}
      {hasRestartBackup && (
        <div
          role="status"
          data-testid="restart-backup-banner"
          className="flex items-center justify-between gap-2 border-b border-bc-border bg-bc-panel px-3 py-1 text-xs text-bc-text-muted shrink-0"
        >
          <span>Merge restarted. Previous resolutions are backed up in memory for one step.</span>
          <button
            type="button"
            data-testid="restore-restart-backup-btn"
            onClick={onRestoreRestartBackup}
            className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-0.5 text-bc-text hover:border-bc-blue"
          >
            <Undo2 size={11} /> Restore previous resolutions
          </button>
        </div>
      )}

      {/* Body: optional left queue + main panes + optional right queue */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {queueDock === "left" && queuePanel}

        <div className="flex flex-1 min-w-0 flex-col overflow-hidden">
          {layoutPreset === "review" ? (
            <div className="flex-[3] min-h-[220px] overflow-hidden">
              <ReviewCardView
                result={result}
                review={activeReview}
                counters={counters}
                readOnly={readOnly}
                onResolve={onResolveChoice}
                onEditOutput={onEditSegmentOutput}
                onToggleReviewed={onToggleReviewed}
                onReset={onResetSegment}
                onNoteChange={onNoteChange}
                onPrev={onPrevInFilter}
                onNext={onNextInFilter}
              />
            </div>
          ) : layoutPreset !== "focus-output" ? (
            <>
              <div
                data-testid="merge-pane-headers"
                className="flex border-b border-bc-border bg-bc-panel shrink-0 text-xs font-semibold text-bc-text-muted uppercase tracking-wide"
              >
                <div className={clsx(showBase ? "w-1/4" : "w-1/3", "px-2 py-1")}>Left</div>
                {showBase && (
                  <div className="w-1/5 px-2 py-1 border-l border-bc-border/40">Base</div>
                )}
                <div className={clsx(showBase ? "w-1/4" : "w-1/3", "px-2 py-1 border-l border-bc-border/40")}>
                  Right
                </div>
                <div className="flex-1 px-2 py-1 border-l border-bc-border/40">Output</div>
              </div>
              <div
                className="flex-[3] min-h-[200px] overflow-hidden"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                <VirtualRows
                  ref={virtualRef}
                  rows={rows}
                  rowHeight={lineHeight}
                  overscan={8}
                  variableHeight={wordWrap}
                  measureResetKey={`${fontSize}-${showBase ? 4 : 3}`}
                  renderRow={(row, index, meta) => renderMergeRow(row, index, meta, hScrollLeft)}
                  onApproximateChange={onApproximateChange}
                  colCount={showBase ? 4 : 3}
                  ariaLabel="Three-way text merge"
                  activeIndex={activeRow}
                  onActiveIndexChange={onActiveRowChange}
                  testId="text-merge-grid"
                />
              </div>
              {showHScroll && (
                <div
                  ref={hScrollRef}
                  data-testid="merge-shared-hscroll"
                  aria-label="Horizontal scroll for merge panes"
                  onScroll={(e) => setHScrollLeft(e.currentTarget.scrollLeft)}
                  className="h-3.5 overflow-x-auto overflow-y-hidden border-t border-bc-border/50 bg-bc-panel/50 shrink-0"
                >
                  <div style={{ width: estimatedContentWidth, height: 1 }} />
                </div>
              )}
            </>
          ) : null}

          {/* Editable Output Pane */}
          <div
            className={clsx(
              "flex flex-col border-t border-bc-border overflow-hidden",
              layoutPreset === "focus-output" ? "flex-1 min-h-0" : "flex-[2] min-h-[160px]"
            )}
          >
            <div className="flex items-center justify-between border-b border-bc-border/60 bg-bc-panel px-2.5 py-1 text-xs text-bc-text-muted shrink-0">
              <span className="font-semibold uppercase tracking-wide">
                Merged Output {readOnly ? "(Read-only)" : "(Editable)"}
                {dirty ? " •" : ""}
              </span>
              <span>
                {outputLineCount} lines{forceMarkers ? " · Conflict markers in text" : ""}
              </span>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <EditorPane
                key={outputDocKey}
                ref={outputEditorRef}
                side="output"
                initialDoc={outputDoc}
                readOnly={readOnly}
                lineNumbers
                wordWrap={wordWrap}
                fontSize={fontSize}
                decorations={outputDecorations}
                tabWidth={tabWidth}
                grammar={activeGrammar}
                ariaLabel="Merge output editor"
                testId="merge-output-editor"
                onChange={onOutputChange}
                onSelectionChange={onOutputSelectionChange}
                onUndoRequest={onOutputUndo}
                onRedoRequest={onOutputRedo}
                onSaveShortcut={onSaveShortcut}
              />
            </div>
          </div>
        </div>

        {queueDock === "right" && queuePanel}
      </div>
    </div>
  );
}
