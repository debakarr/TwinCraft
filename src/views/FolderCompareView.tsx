import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { StatusIcon } from "@/components/StatusIcon";
import { compareFolders, copyToSide, deleteEntry } from "@/lib/api";
import { formatBytes, formatTimestamp } from "@/lib/api";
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
  ChevronDown as ChevronDownIcon,
} from "lucide-react";
import { clsx } from "clsx";

export function FolderCompareView() {
  const { activeParams } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<FolderCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [options, setOptions] = useState<FolderCompareOptions>({
    compare_contents: false,
    include_hidden: true,
    include_subfolders: true,
    file_filter: null,
    exclude_filter: null,
    respect_case: false,
  });
  const [displayFilter, setDisplayFilter] = useState<"all" | "diffs" | "left" | "right">("all");
  const scrollRef = useRef<HTMLDivElement>(null);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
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
      setError(String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath, options]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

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
      const src = dir === "left-to-right" ? entry.left_path : entry.right_path;
      const dst = dir === "left-to-right" ? entry.right_path : entry.left_path;
      if (!src || !dst) return;
      try {
        await copyToSide(src, dst, entry.is_directory, true);
        await runCompare();
      } catch (e) {
        setError(String(e));
      }
    },
    [runCompare]
  );

  const handleDelete = useCallback(
    async (entry: FolderEntry, side: "left" | "right") => {
      const path = side === "left" ? entry.left_path : entry.right_path;
      if (!path) return;
      try {
        await deleteEntry(path, entry.is_directory);
        await runCompare();
      } catch (e) {
        setError(String(e));
      }
    },
    [runCompare]
  );

  const flatEntries = useMemo(() => {
    if (!result) return [];
    const flat: { entry: FolderEntry; depth: number }[] = [];
    const walk = (entries: FolderEntry[], depth: number) => {
      for (const e of entries) {
        if (displayFilter === "diffs" && (e.status === "equal" || e.status === "folder_equal")) return;
        if (displayFilter === "left" && e.status !== "left_only" && e.status !== "folder_left_only") {
          if (e.is_directory && expanded.has(e.relative_path)) {
            walk(e.children, depth + 1);
          }
          continue;
        }
        if (displayFilter === "right" && e.status !== "right_only" && e.status !== "folder_right_only") {
          if (e.is_directory && expanded.has(e.relative_path)) {
            walk(e.children, depth + 1);
          }
          continue;
        }
        flat.push({ entry: e, depth });
        if (e.is_directory && expanded.has(e.relative_path)) {
          walk(e.children, depth + 1);
        }
      }
    };
    walk(result.entries, 0);
    return flat;
  }, [result, expanded, displayFilter]);

  const handleCopySelected = useCallback(
    (dir: "left-to-right" | "right-to-left") => {
      if (!result || !selected) return;
      const findEntry = (entries: FolderEntry[]): FolderEntry | null => {
        for (const e of entries) {
          if (e.relative_path === selected) return e;
          if (e.children.length) {
            const found = findEntry(e.children);
            if (found) return found;
          }
        }
        return null;
      };
      const entry = findEntry(result.entries);
      if (entry) handleCopy(entry, dir);
    },
    [result, selected, handleCopy]
  );

  const stats = result?.stats;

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
            title="Compare contents (CRC)"
            active={options.compare_contents}
            onClick={() => setOptions((o) => ({ ...o, compare_contents: !o.compare_contents }))}
          >
            <RefreshCw size={16} /> CRC
          </ToolButton>
          <ToolButton
            title={options.include_hidden ? "Hide hidden files" : "Show hidden files"}
            active={options.include_hidden}
            onClick={() => setOptions((o) => ({ ...o, include_hidden: !o.include_hidden }))}
          >
            {options.include_hidden ? <Eye size={16} /> : <EyeOff size={16} />}
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Copy selected left to right" onClick={() => handleCopySelected("left-to-right")}>
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton title="Copy selected right to left" onClick={() => handleCopySelected("right-to-left")}>
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Show all"
            active={displayFilter === "all"}
            onClick={() => setDisplayFilter("all")}
          >
            All
          </ToolButton>
          <ToolButton
            title="Show differences only"
            active={displayFilter === "diffs"}
            onClick={() => setDisplayFilter("diffs")}
          >
            <ChevronDownIcon size={16} /> Diffs
          </ToolButton>
          <ToolButton
            title="Show left-only"
            active={displayFilter === "left"}
            onClick={() => setDisplayFilter("left")}
          >
            <ArrowLeft size={16} /> Left
          </ToolButton>
          <ToolButton
            title="Show right-only"
            active={displayFilter === "right"}
            onClick={() => setDisplayFilter("right")}
          >
            <ArrowRight size={16} /> Right
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Expand all" onClick={() => {
            if (!result) return;
            const all = new Set<string>();
            const walk = (es: FolderEntry[]) => { for (const e of es) { if (e.is_directory) { all.add(e.relative_path); walk(e.children); } } };
            walk(result.entries);
            setExpanded(all);
          }}>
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
              <span className="text-bc-newer">Newer: {stats.left_newer + stats.right_newer}</span>
              <span>Folders: {stats.folders_compared}</span>
            </>
          )}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      {error ? (
        <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">
          {error}
        </div>
      ) : !result ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {loading ? "Comparing folders..." : "Select folders to compare"}
        </div>
      ) : (
        <div ref={scrollRef} className="h-full overflow-auto">
          <table className="w-full text-sm" style={{ tableLayout: "fixed" }}>
            <thead className="sticky top-0 bg-bc-panel border-b border-bc-border z-10">
              <tr>
                <th className="text-left px-2 py-1.5 font-medium w-8"></th>
                <th className="text-left px-2 py-1.5 font-medium w-8"></th>
                <th className="text-left px-2 py-1.5 font-medium">Name</th>
                <th className="text-right px-2 py-1.5 font-medium w-24">Left Size</th>
                <th className="text-right px-2 py-1.5 font-medium w-40">Left Modified</th>
                <th className="text-right px-2 py-1.5 font-medium w-24">Right Size</th>
                <th className="text-right px-2 py-1.5 font-medium w-40">Right Modified</th>
                <th className="text-center px-2 py-1.5 font-medium w-20">Actions</th>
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
                  onDelete={(side) => handleDelete(entry, side)}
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
    </ComparisonShell>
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
}: FolderRowProps) {
  const [showActions, setShowActions] = useState(false);
  const hasChildren = entry.has_children;

  return (
    <tr
      className={clsx(
        "tree-row border-b border-bc-border/30 cursor-pointer",
        selected && "bg-blue-50 dark:bg-blue-950/30"
      )}
      onClick={onSelect}
      onMouseEnter={() => setShowActions(true)}
      onMouseLeave={() => setShowActions(false)}
    >
      <td className="px-1 py-1 text-center">
        {entry.is_directory ? (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className="text-bc-text-muted hover:text-bc-text"
          >
            {hasChildren ? (
              expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />
            ) : (
              <span className="inline-block w-3.5" />
            )}
          </button>
        ) : null}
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
        {entry.left_size !== null ? formatBytes(entry.left_size) : ""}
      </td>
      <td className="px-2 py-1 text-right text-xs text-bc-text-muted">
        {entry.left_modified !== null ? formatTimestamp(entry.left_modified) : ""}
      </td>
      <td className="px-2 py-1 text-right text-xs text-bc-text-muted tabular-nums">
        {entry.right_size !== null ? formatBytes(entry.right_size) : ""}
      </td>
      <td className="px-2 py-1 text-right text-xs text-bc-text-muted">
        {entry.right_modified !== null ? formatTimestamp(entry.right_modified) : ""}
      </td>
      <td className="px-1 py-1 text-center">
        {showActions && !entry.is_directory && (
          <div className="flex items-center justify-center gap-0.5">
            <button
              onClick={(e) => { e.stopPropagation(); onCopy("left-to-right"); }}
              className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-right"
              title="Copy to right"
            >
              <ArrowRight size={12} />
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); onCopy("right-to-left"); }}
              className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-left"
              title="Copy to left"
            >
              <ArrowLeft size={12} />
            </button>
            {entry.left_path && (
              <button
                onClick={(e) => { e.stopPropagation(); onDelete("left"); }}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-diff"
                title="Delete left"
              >
                <Trash2 size={12} />
              </button>
            )}
            {entry.right_path && (
              <button
                onClick={(e) => { e.stopPropagation(); onDelete("right"); }}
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
