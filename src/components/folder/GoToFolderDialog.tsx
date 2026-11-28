import { useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { Folder, X } from "lucide-react";
import { formatFsError, joinFsPath, statPath, type FsPath } from "@/lib/fs";
import { formatLogicalDisplayPath, resolveAddressInput } from "@/lib/folder";
import { BidiText, useT } from "@/lib/i18n";

export interface GoToFolderDialogProps {
  leftPath: FsPath;
  rightPath: FsPath;
  leftBaseRoot?: FsPath;
  rightBaseRoot?: FsPath;
  initialSide: "left" | "right";
  recentFolders: readonly FsPath[];
  treeDirectories: readonly { relativePath: string; name: string }[];
  onNavigate: (side: "left" | "right", targetPath: FsPath) => Promise<boolean>;
  onClose: () => void;
}

interface FolderSuggestion {
  label: string;
  targetPath: FsPath;
  source: "recent" | "tree";
}

export function GoToFolderDialog({
  leftPath,
  rightPath,
  leftBaseRoot,
  rightBaseRoot,
  initialSide,
  recentFolders,
  treeDirectories,
  onNavigate,
  onClose,
}: GoToFolderDialogProps) {
  const tr = useT();
  const [side, setSide] = useState<"left" | "right">(initialSide);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const currentPath = side === "left" ? leftPath : rightPath;
  const baseRoot = side === "left" ? leftBaseRoot : rightBaseRoot;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const suggestions = useMemo<FolderSuggestion[]>(() => {
    const q = query.trim().toLowerCase();
    const out: FolderSuggestion[] = [];
    const seen = new Set<string>();

    if (currentPath) {
      for (const dir of treeDirectories) {
        if (out.length >= 25) break;
        if (q && !dir.relativePath.toLowerCase().includes(q) && !dir.name.toLowerCase().includes(q)) {
          continue;
        }
        const full = joinFsPath(currentPath, dir.relativePath);
        if (seen.has(full)) continue;
        seen.add(full);
        out.push({
          label: dir.relativePath,
          targetPath: full,
          source: "tree",
        });
      }
    }

    for (const r of recentFolders) {
      if (out.length >= 35) break;
      if (!r || seen.has(r)) continue;
      const disp = formatLogicalDisplayPath(r);
      if (q && !disp.toLowerCase().includes(q)) continue;
      seen.add(r);
      out.push({
        label: disp,
        targetPath: r,
        source: "recent",
      });
    }

    return out;
  }, [query, currentPath, treeDirectories, recentFolders]);

  useEffect(() => {
    setActiveIdx(0);
  }, [suggestions.length, side]);

  const navigateTo = async (candidatePath?: FsPath) => {
    let target = candidatePath;
    if (!target) {
      if (query.trim().length === 0 && suggestions[activeIdx]) {
        target = suggestions[activeIdx].targetPath;
      } else {
        const res = resolveAddressInput(query, currentPath, baseRoot);
        if (!res.ok) {
          setError(res.reason);
          return;
        }
        target = res.path;
      }
    }
    setSubmitting(true);
    setError(null);
    try {
      const st = await statPath(target);
      if (st.kind !== "dir") {
        setError(tr("folder.nav.notAFolder"));
        return;
      }
      const ok = await onNavigate(side, target);
      if (ok) onClose();
    } catch (e) {
      setError(formatFsError(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-goto-title"
        data-testid="folder-goto-dialog"
        className="w-full max-w-lg rounded-lg border border-tc-border bg-tc-panel p-4 shadow-xl"
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 id="folder-goto-title" className="text-sm font-semibold">
            {tr("folder.nav.goToFolder")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={tr("common.action.cancel")}
            className="rounded p-1 text-tc-text-muted hover:bg-tc-border/40 hover:text-tc-text"
          >
            <X size={15} />
          </button>
        </div>

        <div className="mb-2 flex items-center gap-2 text-xs">
          <span className="text-tc-text-muted">{tr("folder.nav.targetPane")}:</span>
          <div className="inline-flex rounded border border-tc-border overflow-hidden">
            <button
              type="button"
              data-testid="folder-goto-side-left"
              onClick={() => setSide("left")}
              className={clsx(
                "px-2.5 py-1",
                side === "left"
                  ? "bg-tc-blue text-white font-medium"
                  : "text-tc-text-muted hover:text-tc-text"
              )}
            >
              {tr("common.side.left")}
            </button>
            <button
              type="button"
              data-testid="folder-goto-side-right"
              onClick={() => setSide("right")}
              className={clsx(
                "border-l border-tc-border px-2.5 py-1",
                side === "right"
                  ? "bg-tc-blue text-white font-medium"
                  : "text-tc-text-muted hover:text-tc-text"
              )}
            >
              {tr("common.side.right")}
            </button>
          </div>
          {currentPath && (
            <span className="truncate font-mono text-[11px] text-tc-text-muted">
              <BidiText>{formatLogicalDisplayPath(currentPath)}</BidiText>
            </span>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void navigateTo();
          }}
        >
          <input
            ref={inputRef}
            type="text"
            value={query}
            disabled={submitting}
            data-testid="folder-goto-input"
            placeholder={tr("folder.nav.goToPlaceholder")}
            onChange={(e) => {
              setQuery(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && suggestions.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => Math.min(suggestions.length - 1, i + 1));
              } else if (e.key === "ArrowUp" && suggestions.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => Math.max(0, i - 1));
              }
            }}
            className="w-full rounded border border-tc-border bg-tc-bg px-3 py-1.5 font-mono text-xs text-tc-text outline-none focus:border-tc-blue"
            spellCheck={false}
          />

          {error && (
            <div
              role="alert"
              data-testid="folder-goto-error"
              className="mt-2 rounded border border-tc-diff/40 bg-tc-diff/10 px-2.5 py-1 text-xs text-tc-diff"
            >
              {error}
            </div>
          )}

          <div
            role="listbox"
            aria-label="Folder suggestions"
            className="mt-2 max-h-48 overflow-auto rounded border border-tc-border/70 bg-tc-bg/50"
          >
            {suggestions.length === 0 ? (
              <div className="px-3 py-3 text-center text-xs text-tc-text-muted">
                {tr("folder.nav.noSuggestions")}
              </div>
            ) : (
              suggestions.map((s, idx) => (
                <button
                  key={`${s.source}:${s.targetPath}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIdx}
                  data-testid={`folder-goto-suggestion-${idx}`}
                  onClick={() => void navigateTo(s.targetPath)}
                  className={clsx(
                    "flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs",
                    idx === activeIdx
                      ? "bg-tc-selected-bg text-tc-text"
                      : "text-tc-text-muted hover:bg-tc-text/[0.04] hover:text-tc-text"
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <Folder size={12} className="shrink-0 text-tc-blue" />
                    <BidiText className="truncate font-mono">{s.label}</BidiText>
                  </span>
                  <span className="shrink-0 rounded bg-tc-border/50 px-1.5 py-0.5 text-[10px]">
                    {s.source}
                  </span>
                </button>
              ))
            )}
          </div>

          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
            >
              {tr("common.action.cancel")}
            </button>
            <button
              type="submit"
              disabled={submitting || (!query.trim() && suggestions.length === 0)}
              data-testid="folder-goto-submit"
              className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
            >
              {tr("folder.nav.open")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
