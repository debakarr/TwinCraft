import { useState, useCallback, useEffect, useMemo } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { StatusIcon } from "@/components/StatusIcon";
import { compareFolders, copyToSide, deleteEntry, syncFolders, canWrite, defaultFolderOptions, type SyncDirection, type SyncOutcome } from "@/lib/api";
import { formatBytes, formatTimestamp } from "@/lib/format";
import { getDirFile, storeFile } from "@/lib/fileStore";
import { useAppStore } from "@/stores/appStore";
import type { FolderCompareResult, FolderEntry, FolderCompareOptions } from "@/types";
import {
  ChevronRight,
  ChevronDown,
  ArrowRight,
  ArrowLeft,
  Trash2,
  Eye,
  EyeOff,
  RefreshCw,
  ChevronUp,
  Hash,
  Filter,
  Play,
} from "lucide-react";
import { clsx } from "clsx";

type DisplayFilter = "all" | "diffs" | "left" | "right";
type SortKey = "name" | "status" | "left_size" | "right_size" | "left_modified" | "right_modified";

export function FolderCompareView() {
  const { activeParams, openComparison } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<FolderCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ side: "left" | "right"; entry: FolderEntry } | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortAsc, setSortAsc] = useState(true);
  const [options, setOptions] = useState<FolderCompareOptions>(defaultFolderOptions);
  const [displayFilter, setDisplayFilter] = useState<DisplayFilter>("all");
  const [showFilters, setShowFilters] = useState(false);

  const writable = useMemo(
    () => !!(leftPath && rightPath && canWrite(leftPath, rightPath)),
    [leftPath, rightPath]
  );

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    try {
      const r = await compareFolders(leftPath, rightPath, options);
      setResult(r);
      const initExpanded = new Set<string>();
      const collectDirs = (entries: FolderEntry[]) => {
        for (const e of entries) {
          if (e.is_directory) {
            initExpanded.add(e.relative_path);
            collectDirs(e.children);
          }
        }
      };
      collectDirs(r.entries);
      setExpanded(initExpanded);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath, options]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

  const handleOpenInDiff = useCallback(
    (entry: FolderEntry) => {
      if (entry.is_directory) return;
      const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
      const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
      if (!hasLeft || !hasRight) return;
      const lf = getDirFile(leftPath, entry.relative_path);
      const rf = getDirFile(rightPath, entry.relative_path);
      if (!lf || !rf) return;
      openComparison("text", { left: storeFile(lf), right: storeFile(rf) });
    },
    [leftPath, rightPath, openComparison]
  );

  const toggleExpand = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleCopy = useCallback(
    async (entry: FolderEntry, dir: "left-to-right" | "right-to-left") => {
      try {
        await copyToSide(dir, leftPath, rightPath, entry.relative_path);
        await runCompare();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [leftPath, rightPath, runCompare]
  );

  const handleDeleteConfirmed = useCallback(async () => {
    if (!confirmDelete) return;
    const { side, entry } = confirmDelete;
    setConfirmDelete(null);
    try {
      await deleteEntry(side, leftPath, rightPath, entry.relative_path);
      await runCompare();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [confirmDelete, leftPath, rightPath, runCompare]);

  const handleSync = useCallback(
    async (direction: SyncDirection) => {
      if (!result) return;
      setLoading(true);
      setError(null);
      try {
        const outcome: SyncOutcome = await syncFolders(result, leftPath, rightPath, direction);
        const parts = [`copied ${outcome.copied}`, `deleted ${outcome.deleted}`];
        if (outcome.skipped_conflicts > 0) parts.push(`skipped ${outcome.skipped_conflicts}`);
        setStatusMsg(`Sync complete: ${parts.join(", ")}`);
        if (outcome.errors.length > 0) setError(outcome.errors.slice(0, 3).join("; "));
        await runCompare();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [result, leftPath, rightPath, runCompare]
  );

  const flatEntries = useMemo(() => {
    if (!result) return [];
    const flat: { entry: FolderEntry; depth: number }[] = [];
    const matchesFilter = (e: FolderEntry): boolean => {
      switch (displayFilter) {
        case "diffs":
          return e.status !== "equal" && e.status !== "folder_equal";
        case "left":
          return (
            e.status === "left_only" ||
            e.status === "folder_left_only" ||
            e.is_directory
          );
        case "right":
          return (
            e.status === "right_only" ||
            e.status === "folder_right_only" ||
            e.is_directory
          );
        default:
          return true;
      }
    };
    const walk = (entries: FolderEntry[], depth: number) => {
      for (const e of entries) {
        const show = matchesFilter(e);
        if (show) flat.push({ entry: e, depth });
        if (e.is_directory && expanded.has(e.relative_path)) {
          walk(e.children, depth + 1);
        }
      }
    };
    const sorted = sortEntries(result.entries, sortKey, sortAsc);
    walk(sorted, 0);
    return flat;

    function sortEntries(entries: FolderEntry[], key: SortKey, asc: boolean): FolderEntry[] {
      const dir = asc ? 1 : -1;
      return [...entries].sort((a, b) => {
        if (a.is_directory !== b.is_directory) return a.is_directory ? -1 : 1;
        let cmp = 0;
        switch (key) {
          case "name":
            cmp = a.name.localeCompare(b.name);
            break;
          case "status":
            cmp = a.status.localeCompare(b.status);
            break;
          case "left_size":
            cmp = (a.left_size ?? -1) - (b.left_size ?? -1);
            break;
          case "right_size":
            cmp = (a.right_size ?? -1) - (b.right_size ?? -1);
            break;
          case "left_modified":
            cmp = (a.left_modified ?? 0) - (b.left_modified ?? 0);
            break;
          case "right_modified":
            cmp = (a.right_modified ?? 0) - (b.right_modified ?? 0);
            break;
        }
        return cmp * dir;
      });
    }
  }, [result, expanded, displayFilter, sortKey, sortAsc]);

  const findSelectedEntry = useCallback((): FolderEntry | null => {
    if (!result || !selected) return null;
    const stack = [...result.entries];
    while (stack.length) {
      const e = stack.pop()!;
      if (e.relative_path === selected) return e;
      stack.push(...e.children);
    }
    return null;
  }, [result, selected]);

  const stats = result?.stats;
  const hasSelectionWithBothSides =
    !!findSelectedEntry() &&
    findSelectedEntry()!.status !== "left_only" &&
    findSelectedEntry()!.status !== "right_only";

  return (
    <ComparisonShell
      type="folder"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      toolbar={
        <>
          <ToolButton
            title="Compare contents (SHA-256)"
            active={options.compare_contents}
            onClick={() => setOptions((o) => ({ ...o, compare_contents: !o.compare_contents }))}
          >
            <Hash size={16} /> Contents
          </ToolButton>
          <ToolButton
            title={options.include_hidden ? "Hide hidden files" : "Show hidden files"}
            active={options.include_hidden}
            onClick={() => setOptions((o) => ({ ...o, include_hidden: !o.include_hidden }))}
          >
            {options.include_hidden ? <Eye size={16} /> : <EyeOff size={16} />}
          </ToolButton>
          <ToolButton title="Filename filters" active={showFilters} onClick={() => setShowFilters((s) => !s)}>
            <Filter size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Copy selected to right"
            onClick={() => {
              const e = findSelectedEntry();
              if (e && e.status !== "left_only") handleCopy(e, "left-to-right");
            }}
            disabled={!selected || !hasSelectionWithBothSides || !writable}
          >
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton
            title="Copy selected to left"
            onClick={() => {
              const e = findSelectedEntry();
              if (e && e.status !== "right_only") handleCopy(e, "right-to-left");
            }}
            disabled={!selected || !hasSelectionWithBothSides || !writable}
          >
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolSeparator />
          <span className="text-xs text-bc-text-muted px-1">Sync:</span>
          <ToolButton
            title="Mirror: make right identical to left"
            onClick={() => handleSync("mirror")}
            disabled={!result || loading || !writable}
          >
            <Play size={14} /> Mirror →
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Show all" active={displayFilter === "all"} onClick={() => setDisplayFilter("all")}>
            All
          </ToolButton>
          <ToolButton title="Show differences only" active={displayFilter === "diffs"} onClick={() => setDisplayFilter("diffs")}>
            Diffs
          </ToolButton>
          <ToolButton title="Show left-only files" active={displayFilter === "left"} onClick={() => setDisplayFilter("left")}>
            <ArrowLeft size={16} /> Left
          </ToolButton>
          <ToolButton title="Show right-only files" active={displayFilter === "right"} onClick={() => setDisplayFilter("right")}>
            <ArrowRight size={16} /> Right
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Expand all"
            onClick={() => {
              if (!result) return;
              const all = new Set<string>();
              const walk = (es: FolderEntry[]) => {
                for (const e of es) {
                  if (e.is_directory) {
                    all.add(e.relative_path);
                    walk(e.children);
                  }
                }
              };
              walk(result.entries);
              setExpanded(all);
            }}
          >
            <ChevronDown size={16} />
          </ToolButton>
          <ToolButton title="Collapse all" onClick={() => setExpanded(new Set())}>
            <ChevronUp size={16} />
          </ToolButton>
        </>
      }
      footer={
        <div className="flex items-center gap-4 flex-wrap">
          {stats && (
            <>
              <span>Equal: {stats.equal}</span>
              <span className="text-bc-diff">Different: {stats.different}</span>
              <span className="text-bc-left">Left only: {stats.left_only}</span>
              <span className="text-bc-right">Right only: {stats.right_only}</span>
              <span>Folders: {stats.folders_compared}</span>
            </>
          )}
          {!writable && result && (
            <span className="italic">read-only — pick folders via Browse in a Chromium browser to enable copying</span>
          )}
          {statusMsg && <span className="text-bc-equal">{statusMsg}</span>}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      {showFilters && (
        <div className="absolute top-0 left-0 right-0 z-20 flex items-center gap-3 px-4 py-2 bg-bc-panel border-b border-bc-border shadow">
          <label className="text-xs text-bc-text-muted flex items-center gap-1.5 flex-1">
            Include:
            <input
              type="text"
              value={options.file_filter}
              onChange={(e) => setOptions((o) => ({ ...o, file_filter: e.target.value }))}
              placeholder="*.txt; *.md"
              className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-0.5 text-sm outline-none focus:border-bc-blue"
              spellCheck={false}
            />
          </label>
          <label className="text-xs text-bc-text-muted flex items-center gap-1.5 flex-1">
            Exclude:
            <input
              type="text"
              value={options.exclude_filter}
              onChange={(e) => setOptions((o) => ({ ...o, exclude_filter: e.target.value }))}
              placeholder="*.log; node_modules/**"
              className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-0.5 text-sm outline-none focus:border-bc-blue"
              spellCheck={false}
            />
          </label>
          <ToolButton title="Apply filters" onClick={runCompare} disabled={loading}>
            <RefreshCw size={14} /> Apply
          </ToolButton>
        </div>
      )}
      {error && !result ? (
        <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">{error}</div>
      ) : !result ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {loading ? "Comparing folders..." : "Select folders to compare"}
        </div>
      ) : (
        <div className="h-full overflow-auto">
          <table className="w-full text-sm" style={{ tableLayout: "fixed" }}>
            <thead className="sticky top-0 bg-bc-panel border-b border-bc-border z-10">
              <tr>
                <th className="w-8"></th>
                <th className="w-8"></th>
                <SortHeader label="Name" k="name" {...{ sortKey, sortAsc, setSortKey, setSortAsc }} align="left" />
                <SortHeader label="Size (L)" k="left_size" {...{ sortKey, sortAsc, setSortKey, setSortAsc }} align="right" />
                <SortHeader label="Modified (L)" k="left_modified" {...{ sortKey, sortAsc, setSortKey, setSortAsc }} align="right" />
                <SortHeader label="Size (R)" k="right_size" {...{ sortKey, sortAsc, setSortKey, setSortAsc }} align="right" />
                <SortHeader label="Modified (R)" k="right_modified" {...{ sortKey, sortAsc, setSortKey, setSortAsc }} align="right" />
                <th className="px-2 py-1.5 font-medium w-24 text-center">Actions</th>
              </tr>
            </thead>
            <tbody>
              {flatEntries.map(({ entry, depth }) => (
                <FolderRow
                  key={entry.relative_path}
                  entry={entry}
                  depth={depth}
                  expanded={expanded.has(entry.relative_path)}
                  onToggle={() => toggleExpand(entry.relative_path)}
                  selected={selected === entry.relative_path}
                  onSelect={() => setSelected(entry.relative_path)}
                  onCopy={(dir) => handleCopy(entry, dir)}
                  onDelete={(side) => setConfirmDelete({ side, entry })}
                  onOpen={() => handleOpenInDiff(entry)}
                  writable={writable}
                />
              ))}
              {flatEntries.length === 0 && (
                <tr>
                  <td colSpan={8} className="text-center text-bc-text-muted py-8">
                    No items to display
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {confirmDelete && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-30">
          <div className="bg-bc-panel border border-bc-border rounded-lg p-4 max-w-md shadow-xl">
            <h3 className="font-semibold mb-2">Confirm delete</h3>
            <p className="text-sm text-bc-text-muted mb-4">
              Permanently delete{" "}
              <span className="text-bc-text font-mono">
                {confirmDelete.side === "left" ? "LEFT" : "RIGHT"}
              </span>{" "}
              <span className="text-bc-text font-mono">{confirmDelete.entry.relative_path}</span>
              {confirmDelete.entry.is_directory ? " and everything inside it?" : "?"}
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmDelete(null)}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
              <button
                onClick={handleDeleteConfirmed}
                className="rounded-md bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 text-sm font-medium"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </ComparisonShell>
  );
}

function SortHeader({
  label,
  k,
  sortKey,
  sortAsc,
  setSortKey,
  setSortAsc,
  align,
}: {
  label: string;
  k: SortKey;
  sortKey: SortKey;
  sortAsc: boolean;
  setSortKey: (k: SortKey) => void;
  setSortAsc: (a: boolean) => void;
  align: "left" | "right";
}) {
  const active = sortKey === k;
  return (
    <th
      className={clsx(
        "px-2 py-1.5 font-medium cursor-pointer select-none hover:text-bc-text",
        align === "right" ? "text-right w-32" : "text-left"
      )}
      onClick={() => {
        if (active) setSortAsc(!sortAsc);
        else {
          setSortKey(k);
          setSortAsc(true);
        }
      }}
    >
      {label}
      {active && (sortAsc ? " ↑" : " ↓")}
    </th>
  );
}

interface FolderRowProps {
  entry: FolderEntry;
  depth: number;
  expanded: boolean;
  onToggle: () => void;
  selected: boolean;
  onSelect: () => void;
  onCopy: (dir: "left-to-right" | "right-to-left") => void;
  onDelete: (side: "left" | "right") => void;
  onOpen: () => void;
  writable: boolean;
}

function FolderRow({
  entry,
  depth,
  expanded,
  onToggle,
  selected,
  onSelect,
  onCopy,
  onDelete,
  onOpen,
  writable,
}: FolderRowProps) {
  const [hovered, setHovered] = useState(false);
  const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
  const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
  const canOpenInDiff = !entry.is_directory && hasLeft && hasRight;

  return (
    <tr
      className={clsx(
        "tree-row border-b border-bc-border/30 cursor-pointer",
        selected && "bg-blue-50 dark:bg-blue-950/30"
      )}
      onClick={onSelect}
      onDoubleClick={onOpen}
      title={canOpenInDiff ? "Double-click to open in Text Compare" : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <td className="px-1 py-1 text-center">
        {entry.is_directory && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className="text-bc-text-muted hover:text-bc-text"
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        )}
      </td>
      <td className="px-1 py-1 text-center">
        <StatusIcon status={entry.status} size={14} />
      </td>
      <td className="px-2 py-1 truncate">
        <div className="flex items-center gap-1.5" style={{ paddingLeft: depth * 16 }}>
          <span className={entry.is_directory ? "font-medium" : ""}>{entry.name}</span>
        </div>
      </td>
      <td className="px-2 py-1 text-right text-xs text-bc-text-muted tabular-nums">
        {formatBytes(entry.left_size)}
      </td>
      <td className="px-2 py-1 text-right text-xs text-bc-text-muted">
        {entry.left_modified !== null ? formatTimestamp(entry.left_modified) : ""}
      </td>
      <td className="px-2 py-1 text-right text-xs text-bc-text-muted tabular-nums">
        {formatBytes(entry.right_size)}
      </td>
      <td className="px-2 py-1 text-right text-xs text-bc-text-muted">
        {entry.right_modified !== null ? formatTimestamp(entry.right_modified) : ""}
      </td>
      <td className="px-1 py-1 text-center">
        {hovered && writable && (
          <div className="flex items-center justify-center gap-0.5">
            {!entry.is_directory && hasLeft && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onCopy("left-to-right");
                }}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-right"
                title="Copy to right"
                disabled={!hasRight}
              >
                <ArrowRight size={12} />
              </button>
            )}
            {!entry.is_directory && hasRight && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onCopy("right-to-left");
                }}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-left"
                title="Copy to left"
              >
                <ArrowLeft size={12} />
              </button>
            )}
            {hasLeft && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete("left");
                }}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-diff"
                title="Delete left"
              >
                <Trash2 size={12} />
              </button>
            )}
            {hasRight && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete("right");
                }}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-diff"
                title="Delete right"
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        )}
      </td>
    </tr>
  );
}
