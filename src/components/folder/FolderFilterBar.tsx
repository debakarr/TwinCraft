import { useEffect, useRef } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  FileText,
  Filter,
  FilterX,
  FolderOpen,
  FolderTree,
  GitBranch,
  Layers,
  Link2,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  ALL_STATUS_GROUPS,
  BUILTIN_DISPLAY_FILTERS,
  STATUS_GROUP_LABELS,
  isFilterStateActive,
  type FilterEvaluationResult,
  type FilterState,
  type FolderDisplayMode,
  type StatusGroup,
} from "@/lib/folder";
import type { EntryStatus } from "@/types";

export interface FolderFilterBarProps {
  filterState: FilterState;
  displayMode: FolderDisplayMode;
  evaluation: FilterEvaluationResult | null;
  statusFilter: EntryStatus | null;
  excludedCount: number;
  alignmentRuleCount: number;
  collisionGroupCount: number;
  allowSelectSuppressed: boolean;
  onChangeFilterState: (next: FilterState) => void;
  onChangeDisplayMode: (mode: FolderDisplayMode) => void;
  onClearAllFilters: () => void;
  onOpenFilterDialog: (initialTab?: "display" | "name" | "other" | "presets") => void;
  onOpenAlignmentModal: () => void;
  onPairByPathSuffix: () => void;
  onToggleAllowSelectSuppressed: () => void;
  onRevealHiddenErrors: () => void;
}

const CHIP_GROUPS: readonly StatusGroup[] = [
  "different",
  "left-newer",
  "right-newer",
  "left-only",
  "right-only",
  "equal",
  "error",
  "unknown",
  "link",
];

function groupTone(group: StatusGroup): string {
  switch (group) {
    case "equal":
      return "text-tc-equal";
    case "different":
      return "text-tc-diff";
    case "left-newer":
    case "right-newer":
      return "text-tc-newer";
    case "left-only":
      return "text-tc-left";
    case "right-only":
      return "text-tc-right";
    case "error":
      return "text-tc-error";
    case "unknown":
      return "text-tc-unknown";
    case "link":
      return "text-tc-link";
  }
}

export function FolderFilterBar({
  filterState,
  displayMode,
  evaluation,
  statusFilter,
  excludedCount,
  alignmentRuleCount,
  collisionGroupCount,
  allowSelectSuppressed,
  onChangeFilterState,
  onChangeDisplayMode,
  onClearAllFilters,
  onOpenFilterDialog,
  onOpenAlignmentModal,
  onPairByPathSuffix,
  onToggleAllowSelectSuppressed,
  onRevealHiddenErrors,
}: FolderFilterBarProps) {
  const quickInputRef = useRef<HTMLInputElement>(null);

  // Mod+F focuses quick filter box; Esc inside clears it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        quickInputRef.current?.focus();
        quickInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const hasAnyActive = isFilterStateActive(filterState, {
    statusFilter,
    excludedPaths: excludedCount > 0 ? new Set(["_"]) : undefined,
  });

  const toggleGroupChip = (group: StatusGroup) => {
    const inInc = filterState.includeGroups.includes(group);
    const inExc = filterState.excludeGroups.includes(group);
    let nextInc = filterState.includeGroups;
    let nextExc = filterState.excludeGroups;

    // 3-state cycle: default -> included (+group) -> excluded (-group) -> default
    if (!inInc && !inExc) {
      nextInc = [...nextInc, group];
    } else if (inInc) {
      nextInc = nextInc.filter((g) => g !== group);
      nextExc = [...nextExc, group];
    } else {
      nextExc = nextExc.filter((g) => g !== group);
    }

    onChangeFilterState({
      ...filterState,
      includeGroups: nextInc,
      excludeGroups: nextExc,
      activePresetId: null,
      activePresetName: null,
    });
  };

  const hiddenErrorCount = evaluation?.hiddenErrorCount ?? 0;
  const activeFilterDef =
    BUILTIN_DISPLAY_FILTERS.find((f) => f.id === filterState.activeId) ?? BUILTIN_DISPLAY_FILTERS[0];

  return (
    <div
      data-testid="folder-filter-bar"
      className="flex flex-col border-b border-tc-border bg-tc-panel/60 text-xs"
    >
      {/* Primary row: display filter dropdown, quick search, quick toggles, display mode, dialogs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-tc-border/40 px-3 py-1.5">
        <label className="flex items-center gap-1.5">
          <Filter size={13} className="text-tc-text-muted shrink-0" />
          <span className="sr-only">Display filter</span>
          <select
            aria-label="Display filter"
            data-testid="folder-display-filter-select"
            value={filterState.activeId}
            onChange={(e) =>
              onChangeFilterState({
                ...filterState,
                activeId: e.target.value,
                activePresetId: null,
                activePresetName: null,
              })
            }
            className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs font-medium text-tc-text outline-none focus:border-tc-blue"
          >
            {BUILTIN_DISPLAY_FILTERS.map((f) => {
              const cnt = evaluation?.filterCounts[f.id];
              const suffix = cnt !== undefined ? ` (${cnt})` : "";
              return (
                <option key={f.id} value={f.id}>
                  {f.label}
                  {suffix}
                </option>
              );
            })}
          </select>
        </label>

        {/* Quick filter input (Mod+F focuses, Esc clears) */}
        <div className="relative flex items-center">
          <Search size={12} className="pointer-events-none absolute left-2 text-tc-text-muted" />
          <input
            ref={quickInputRef}
            type="text"
            aria-label="Quick filter by filename or path"
            data-testid="folder-quick-filter-input"
            value={filterState.quickQuery ?? ""}
            onChange={(e) =>
              onChangeFilterState({
                ...filterState,
                quickQuery: e.target.value,
              })
            }
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (filterState.quickQuery) {
                  onChangeFilterState({ ...filterState, quickQuery: "" });
                } else {
                  quickInputRef.current?.blur();
                }
              }
            }}
            placeholder="Filter name/path… (⌘F)"
            className="w-44 rounded border border-tc-border bg-tc-bg py-1 pl-6 pr-6 text-xs text-tc-text placeholder:text-tc-text-muted outline-none focus:border-tc-blue"
            spellCheck={false}
          />
          {filterState.quickQuery && (
            <button
              type="button"
              aria-label="Clear quick filter"
              data-testid="folder-quick-filter-clear"
              onClick={() => onChangeFilterState({ ...filterState, quickQuery: "" })}
              className="absolute right-1.5 rounded p-0.5 text-tc-text-muted hover:text-tc-text"
            >
              <X size={11} />
            </button>
          )}
        </div>

        {/* Quick toggles: Empty folders, Ignored, Suppressed */}
        <div className="flex items-center gap-1" role="group" aria-label="Filter visibility toggles">
          <button
            type="button"
            data-testid="folder-toggle-empty-folders"
            aria-pressed={filterState.showEmptyFolders}
            disabled={displayMode !== "files-and-folders"}
            title={
              displayMode !== "files-and-folders"
                ? "Empty folders are hidden in flat modes"
                : filterState.showEmptyFolders
                  ? "Showing empty folders (click to hide)"
                  : "Hiding empty folders (click to show)"
            }
            onClick={() =>
              onChangeFilterState({
                ...filterState,
                showEmptyFolders: !filterState.showEmptyFolders,
                activePresetId: null,
                activePresetName: null,
              })
            }
            className={clsx(
              "toolbar-btn inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] disabled:opacity-40",
              filterState.showEmptyFolders
                ? "border-tc-blue/30 bg-tc-blue/10 text-tc-blue"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            <FolderOpen size={11} /> Empty
          </button>
          <button
            type="button"
            data-testid="folder-toggle-ignored"
            aria-pressed={filterState.showIgnored}
            title={
              filterState.showIgnored
                ? "Showing gitignored entries (click to hide)"
                : "Hiding gitignored entries (click to show)"
            }
            onClick={() =>
              onChangeFilterState({
                ...filterState,
                showIgnored: !filterState.showIgnored,
                activePresetId: null,
                activePresetName: null,
              })
            }
            className={clsx(
              "toolbar-btn inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px]",
              filterState.showIgnored
                ? "border-tc-blue/30 bg-tc-blue/10 text-tc-blue"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            <GitBranch size={11} /> Ignored
          </button>
          <button
            type="button"
            data-testid="folder-toggle-suppressed"
            aria-pressed={filterState.showSuppressed}
            title="Show filtered-out items dimmed with their filter reason"
            onClick={() =>
              onChangeFilterState({
                ...filterState,
                showSuppressed: !filterState.showSuppressed,
              })
            }
            className={clsx(
              "toolbar-btn inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px]",
              filterState.showSuppressed
                ? "border-teal-500/40 bg-teal-500/15 text-teal-700 dark:text-teal-300"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            {filterState.showSuppressed ? <Eye size={11} /> : <EyeOff size={11} />} Suppressed
          </button>
          {filterState.showSuppressed && (
            <label
              className="ml-1 inline-flex items-center gap-1 text-[11px] text-teal-700 dark:text-teal-300"
              title="Allow selecting suppressed items for operations"
            >
              <input
                type="checkbox"
                data-testid="folder-allow-select-suppressed"
                checked={allowSelectSuppressed}
                onChange={onToggleAllowSelectSuppressed}
              />
              <span>Include in selection</span>
            </label>
          )}
        </div>

        {/* Display mode switcher: Tree | Files only | Flatten */}
        <div
          className="inline-flex items-center overflow-hidden rounded border border-tc-border bg-tc-bg"
          role="group"
          aria-label="Folder display mode"
        >
          {(
            [
              { id: "files-and-folders", label: "Tree", icon: FolderTree, title: "Show files and folders tree" },
              { id: "files-only", label: "Files", icon: FileText, title: "Show files only with Path column" },
              { id: "flatten", label: "Flatten", icon: Layers, title: "Flatten folders and compare by filename" },
            ] as const
          ).map((m) => {
            const Icon = m.icon;
            const active = displayMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                data-testid={`folder-mode-${m.id}`}
                aria-pressed={active}
                title={m.title}
                onClick={() => onChangeDisplayMode(m.id)}
                className={clsx(
                  "inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium transition-colors",
                  active
                    ? "bg-tc-blue/15 text-tc-blue"
                    : "text-tc-text-muted hover:bg-tc-panel hover:text-tc-text"
                )}
              >
                <Icon size={11} /> {m.label}
              </button>
            );
          })}
        </div>

        {/* Filters... dialog trigger */}
        <button
          type="button"
          data-testid="folder-open-filters-dialog"
          onClick={() => onOpenFilterDialog("display")}
          className={clsx(
            "toolbar-btn inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium",
            hasAnyActive
              ? "border-tc-blue/40 bg-tc-blue/10 text-tc-blue"
              : "border-tc-border text-tc-text-muted hover:text-tc-text"
          )}
        >
          <SlidersHorizontal size={11} /> Filters…
        </button>

        {/* Alignment overrides dialog trigger */}
        <button
          type="button"
          data-testid="folder-alignment-button"
          onClick={onOpenAlignmentModal}
          className={clsx(
            "toolbar-btn inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium",
            alignmentRuleCount > 0
              ? "border-tc-blue/40 bg-tc-blue/10 text-tc-blue"
              : "border-tc-border text-tc-text-muted hover:text-tc-text"
          )}
          title="Configure manual alignment overrides (pair differently named files)"
        >
          <Link2 size={11} />
          {alignmentRuleCount > 0
            ? `${alignmentRuleCount} alignment rule${alignmentRuleCount === 1 ? "" : "s"}`
            : "Align…"}
        </button>

        {/* Active preset / filter indicator + Clear button */}
        {(hasAnyActive || filterState.activePresetName) && (
          <div className="ml-auto flex items-center gap-1.5">
            <span
              data-testid="folder-active-filter-badge"
              className="inline-flex items-center gap-1 rounded bg-tc-blue/10 px-2 py-0.5 text-[11px] font-medium text-tc-blue"
            >
              {filterState.activePresetName
                ? `Preset: ${filterState.activePresetName}`
                : `Filter: ${activeFilterDef.label}`}
            </span>
            <button
              type="button"
              data-testid="folder-clear-all-filters"
              onClick={onClearAllFilters}
              title="Clear all filters without losing folder expansion"
              className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-[11px] text-tc-text hover:bg-tc-bg"
            >
              <FilterX size={11} /> Clear
            </button>
          </div>
        )}

        {/* Hidden errors badge (never silently hide errors) */}
        {hiddenErrorCount > 0 && (
          <button
            type="button"
            data-testid="folder-hidden-errors-badge"
            onClick={onRevealHiddenErrors}
            title="Active filters hide comparison errors — click to include errors"
            className="inline-flex items-center gap-1 rounded border border-tc-error/40 bg-tc-error/10 px-2 py-0.5 text-[11px] font-semibold text-tc-error hover:bg-tc-error/20"
          >
            <AlertTriangle size={11} />
            {hiddenErrorCount} error{hiddenErrorCount === 1 ? "" : "s"} hidden
          </button>
        )}
      </div>

      {/* Secondary compact row: status group toggle chips (only show groups with >0 count or active toggle) */}
      <div
        className="flex flex-wrap items-center gap-1 px-3 py-1"
        role="group"
        aria-label="Status group toggles"
      >
        <span className="mr-1 text-[10px] font-medium uppercase tracking-wide text-tc-text-muted">
          Groups:
        </span>
        {CHIP_GROUPS.map((group) => {
          const count = evaluation?.groupCounts[group] ?? 0;
          const inc = filterState.includeGroups.includes(group);
          const exc = filterState.excludeGroups.includes(group);
          if (count === 0 && !inc && !exc && !ALL_STATUS_GROUPS.includes(group)) return null;
          return (
            <button
              key={group}
              type="button"
              data-testid={`folder-group-chip-${group}`}
              aria-pressed={inc || exc}
              onClick={() => toggleGroupChip(group)}
              title={
                inc
                  ? `Including ${STATUS_GROUP_LABELS[group]} (click to exclude)`
                  : exc
                    ? `Excluding ${STATUS_GROUP_LABELS[group]} (click to reset)`
                    : `Click to force-include ${STATUS_GROUP_LABELS[group]}; click again to exclude`
              }
              className={clsx(
                "inline-flex items-center gap-1 rounded-full border px-2 py-px text-[10px] font-medium transition-colors tabular-nums",
                inc
                  ? "border-tc-blue bg-tc-blue/15 text-tc-blue"
                  : exc
                    ? "border-tc-error/50 bg-tc-error/10 text-tc-error line-through"
                    : "border-tc-border/70 bg-tc-bg/60 hover:bg-tc-bg",
                !inc && !exc && groupTone(group)
              )}
            >
              <span>{inc ? "+" : exc ? "−" : ""}{STATUS_GROUP_LABELS[group]}</span>
              <span className="font-mono opacity-75">{count}</span>
            </button>
          );
        })}
        {evaluation?.expressionError && (
          <span
            data-testid="folder-expression-error-inline"
            role="alert"
            className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-tc-error"
          >
            <AlertTriangle size={11} /> {evaluation.expressionError}
          </span>
        )}
      </div>

      {/* Flatten mode warning & collision disambiguation banner */}
      {displayMode === "flatten" && (
        <div
          role="status"
          data-testid="folder-flatten-warning"
          className="flex flex-wrap items-center justify-between gap-2 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 shadow-[inset_0_1px_0_rgba(245,158,11,0.3)] dark:text-amber-200"
        >
          <div className="flex items-center gap-1.5">
            <AlertTriangle size={13} className="shrink-0" />
            <span>
              <strong>Flatten mode</strong> compares files by filename only and can hide directory
              structure changes. Operations still target real file paths.
              {collisionGroupCount > 0 && (
                <>
                  {" "}
                  <strong>
                    {collisionGroupCount} basename collision{collisionGroupCount === 1 ? "" : "s"}
                  </strong>{" "}
                  marked ambiguous (no guessed pairs).
                </>
              )}
            </span>
          </div>
          {collisionGroupCount > 0 && (
            <button
              type="button"
              data-testid="folder-pair-by-suffix-btn"
              onClick={onPairByPathSuffix}
              className="rounded border border-amber-600/40 bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-500/30 dark:text-amber-100"
            >
              Pair by path suffix
            </button>
          )}
        </div>
      )}
    </div>
  );
}
