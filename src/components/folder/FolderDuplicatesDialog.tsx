import { useEffect, useRef, useState } from "react";
import { clsx } from "clsx";
import { Copy, Link2, Loader2, X } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n";
import {
  collectDuplicateCandidates,
  findDuplicates,
  renamePairOf,
  type DuplicateFile,
  type DuplicateScope,
  type FindDuplicatesResult,
} from "@/lib/folder/duplicates";
import type { FolderEntry } from "@/types";

export interface FolderDuplicatesDialogProps {
  entries: readonly FolderEntry[];
  readFile: (file: DuplicateFile, signal: AbortSignal) => Promise<Uint8Array>;
  /** Select and scroll to a row in the folder tree. */
  onReveal: (entryPath: string) => void;
  /** Align a left-only and a right-only file as one row (a rename). Omit to hide the action. */
  onPairAsRename?: (leftPath: string, rightPath: string) => void;
  onClose: () => void;
}

type State =
  | { kind: "running"; done: number; total: number }
  | { kind: "done"; result: FindDuplicatesResult }
  | { kind: "error"; message: string };

export function FolderDuplicatesDialog({
  entries,
  readFile,
  onReveal,
  onPairAsRename,
  onClose,
}: FolderDuplicatesDialogProps) {
  const tr = useT();
  const [scope, setScope] = useState<DuplicateScope>("cross");
  const [state, setState] = useState<State>({ kind: "running", done: 0, total: 0 });
  const readFileRef = useRef(readFile);
  readFileRef.current = readFile;

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "running", done: 0, total: 0 });
    const candidates = collectDuplicateCandidates(entries);
    findDuplicates(candidates, (f) => readFileRef.current(f, controller.signal), {
      scope,
      signal: controller.signal,
      onProgress: (done, total) => {
        if (!controller.signal.aborted) setState({ kind: "running", done, total });
      },
    })
      .then((result) => {
        if (!controller.signal.aborted) setState({ kind: "done", result });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      });
    return () => controller.abort();
  }, [entries, scope]);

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

  const sideLabel = (side: DuplicateFile["side"]) =>
    side === "left" ? tr("folder.duplicates.sideLeft") : tr("folder.duplicates.sideRight");

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-duplicates-title"
        data-testid="folder-duplicates-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg border border-tc-border bg-tc-panel shadow-xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-tc-border px-4 py-3">
          <div>
            <h3 id="folder-duplicates-title" className="text-sm font-semibold text-tc-text">
              {tr("folder.duplicates.title")}
            </h3>
            <p className="text-xs text-tc-text-muted">{tr("folder.duplicates.intro")}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={tr("folder.duplicates.close")}
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex items-center gap-3 border-b border-tc-border/60 px-4 py-2 text-xs">
          <div role="radiogroup" aria-label={tr("folder.duplicates.scopeLabel")} className="flex gap-1">
            {(["cross", "all"] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={scope === value}
                data-testid={`duplicates-scope-${value}`}
                onClick={() => setScope(value)}
                className={clsx(
                  "rounded-md border px-2 py-1",
                  scope === value
                    ? "border-tc-blue bg-tc-blue/10 text-tc-blue"
                    : "border-tc-border text-tc-text-muted hover:text-tc-text"
                )}
              >
                {value === "cross" ? tr("folder.duplicates.scopeCross") : tr("folder.duplicates.scopeAll")}
              </button>
            ))}
          </div>
          <span className="ml-auto text-tc-text-muted" data-testid="duplicates-summary" aria-live="polite">
            {state.kind === "running" && (
              <span className="inline-flex items-center gap-1">
                <Loader2 size={12} className="animate-spin" />
                {tr("folder.duplicates.progress", { done: state.done, total: state.total })}
              </span>
            )}
            {state.kind === "done" &&
              tr("folder.duplicates.summary", {
                groups: state.result.groups.length,
                files: state.result.groups.reduce((n, g) => n + g.files.length, 0),
              })}
          </span>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3 text-xs">
          {state.kind === "error" && (
            <p className="text-red-500" role="alert">
              {tr("folder.duplicates.failed", { message: state.message })}
            </p>
          )}
          {state.kind === "done" && state.result.groups.length === 0 && (
            <p className="py-6 text-center text-tc-text-muted" data-testid="duplicates-empty">
              {scope === "cross" ? tr("folder.duplicates.noneCross") : tr("folder.duplicates.noneAll")}
            </p>
          )}
          {state.kind === "done" && state.result.groups.length > 0 && (
            <ul className="space-y-2" data-testid="duplicates-groups">
              {state.result.groups.map((group) => {
                const pair = onPairAsRename ? renamePairOf(group) : null;
                return (
                  <li
                    key={group.digest}
                    data-testid="duplicates-group"
                    className="rounded-md border border-tc-border/60 bg-tc-bg/30"
                  >
                    <div className="flex items-center gap-2 border-b border-tc-border/40 px-2.5 py-1.5 text-tc-text-muted">
                      <Copy size={12} aria-hidden="true" />
                      <span>
                        {tr("folder.duplicates.groupHeader", {
                          count: group.files.length,
                          size: formatBytes(group.size),
                        })}
                      </span>
                      {pair && (
                        <button
                          type="button"
                          data-testid="duplicates-pair"
                          title={tr("folder.duplicates.pairTitle")}
                          onClick={() => {
                            onPairAsRename?.(pair.left.path, pair.right.path);
                            onClose();
                          }}
                          className="toolbar-btn ml-auto inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-tc-text"
                        >
                          <Link2 size={12} />
                          {tr("folder.duplicates.pair")}
                        </button>
                      )}
                    </div>
                    <ul>
                      {group.files.map((file) => (
                        <li key={`${file.side}:${file.path}`}>
                          <button
                            type="button"
                            data-testid="duplicates-file"
                            title={tr("folder.duplicates.revealTitle")}
                            onClick={() => {
                              onReveal(file.entryPath);
                              onClose();
                            }}
                            className="flex w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-tc-bg"
                          >
                            <span
                              className={clsx(
                                "w-12 shrink-0 rounded px-1 text-center text-[10px] font-semibold uppercase",
                                file.side === "left" ? "bg-tc-blue/10 text-tc-blue" : "bg-amber-500/10 text-amber-600 dark:text-amber-300"
                              )}
                            >
                              {sideLabel(file.side)}
                            </span>
                            <span className="truncate font-mono text-tc-text">{file.path}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
          )}
          {state.kind === "done" && state.result.errors.length > 0 && (
            <p className="mt-3 text-amber-700 dark:text-amber-300" data-testid="duplicates-errors">
              {tr("folder.duplicates.unreadable", { count: state.result.errors.length })}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
