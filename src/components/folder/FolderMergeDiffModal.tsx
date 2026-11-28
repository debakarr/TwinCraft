import { useEffect, useState } from "react";
import { GitMerge, X } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { isBinarySample, resolveFormat } from "@/lib/formats";
import {
  type FolderMergeEntry,
  type FolderMergeResolution,
} from "@/lib/folder";
import { joinFsPath, readPathBytes, type FsPath } from "@/lib/fs";
import { decodeText } from "@/lib/text";
import { defaultTextOptions, diffText } from "@/lib/textDiff";
import type { DiffLine } from "@/types";

const MAX_PREVIEW_BYTES = 256 * 1024;

export interface FolderMergeDiffModalProps {
  entry: FolderMergeEntry;
  leftRoot: FsPath;
  rightRoot: FsPath;
  onResolve: (resolution: FolderMergeResolution) => void;
  onOpenTextMerge?: () => void;
  onClose: () => void;
}

export function FolderMergeDiffModal({
  entry,
  leftRoot,
  rightRoot,
  onResolve,
  onOpenTextMerge,
  onClose,
}: FolderMergeDiffModalProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [lines, setLines] = useState<DiffLine[]>([]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      setNote(null);
      setLines([]);
      try {
        if (entry.kind !== "file") {
          setNote(`${entry.kind.toUpperCase()}: ${entry.why}`);
          setLoading(false);
          return;
        }
        const maxSize = Math.max(entry.left?.size ?? 0, entry.right?.size ?? 0);
        if (maxSize > MAX_PREVIEW_BYTES) {
          setNote(`File too large for inline preview (${formatBytes(maxSize)}).`);
          setLoading(false);
          return;
        }
        const [lBytes, rBytes] = await Promise.all([
          entry.left ? readPathBytes(joinFsPath(leftRoot, entry.path)) : Promise.resolve(new Uint8Array(0)),
          entry.right ? readPathBytes(joinFsPath(rightRoot, entry.path)) : Promise.resolve(new Uint8Array(0)),
        ]);
        if (cancelled) return;
        const fmt = resolveFormat({ path: entry.path, sample: lBytes.byteLength > 0 ? lBytes : rBytes });
        if (
          isBinarySample(lBytes) ||
          isBinarySample(rBytes) ||
          fmt.view === "hex" ||
          fmt.view === "picture" ||
          fmt.view === "archive"
        ) {
          setNote(
            `Binary or media file (${fmt.label}). Left: ${
              entry.left ? formatBytes(entry.left.size) : "absent"
            }, Right: ${entry.right ? formatBytes(entry.right.size) : "absent"}.`
          );
          setLoading(false);
          return;
        }
        const lText = entry.left ? decodeText(lBytes).text : "";
        const rText = entry.right ? decodeText(rBytes).text : "";
        const diff = diffText(lText, rText, defaultTextOptions);
        if (!cancelled) {
          setLines(diff.lines.slice(0, 400));
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [entry, leftRoot, rightRoot]);

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-merge-diff-title"
        data-testid="folder-merge-diff-modal"
        className="flex max-h-[82vh] w-full max-w-4xl flex-col rounded-lg border border-tc-border bg-tc-panel shadow-xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-tc-border px-4 py-2.5">
          <div className="min-w-0">
            <h3 id="folder-merge-diff-title" className="truncate font-mono text-xs font-semibold text-tc-text">
              {entry.path}
            </h3>
            <p className="text-[11px] text-tc-text-muted">{entry.why}</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {entry.left && (
              <button
                type="button"
                onClick={() => {
                  onResolve("take-left");
                  onClose();
                }}
                className="rounded border border-tc-border px-2 py-1 text-xs font-medium text-tc-blue hover:bg-tc-blue/10"
              >
                Take Left
              </button>
            )}
            {entry.base && (
              <button
                type="button"
                onClick={() => {
                  onResolve("take-base");
                  onClose();
                }}
                className="rounded border border-tc-border px-2 py-1 text-xs font-medium hover:bg-tc-border/40"
              >
                Take Base
              </button>
            )}
            {entry.right && (
              <button
                type="button"
                onClick={() => {
                  onResolve("take-right");
                  onClose();
                }}
                className="rounded border border-tc-border px-2 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10"
              >
                Take Right
              </button>
            )}
            {entry.contentMergeable && entry.mergedText !== undefined && (
              <button
                type="button"
                onClick={() => {
                  onResolve("merge-content");
                  onClose();
                }}
                className="rounded border border-tc-border px-2 py-1 text-xs font-medium text-tc-accent hover:bg-tc-accent/10"
              >
                Merge Content
              </button>
            )}
            {entry.contentMergeable && onOpenTextMerge && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenTextMerge();
                }}
                className="inline-flex items-center gap-1 rounded border border-tc-border px-2 py-1 text-xs font-medium text-tc-blue hover:bg-tc-blue/10"
              >
                <GitMerge size={12} /> Open in Text Merge
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close diff preview"
              className="rounded p-1 text-tc-text-muted hover:bg-tc-border/40 hover:text-tc-text"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-tc-bg font-mono text-xs">
          {loading && <div className="p-6 text-center text-tc-text-muted">Loading diff preview…</div>}
          {error && <div className="p-4 text-tc-error">{error}</div>}
          {note && <div className="p-6 text-center text-tc-text-muted">{note}</div>}
          {!loading && !error && !note && lines.length === 0 && (
            <div className="p-6 text-center text-tc-text-muted">No line differences between Left and Right.</div>
          )}
          {!loading && !error && !note && lines.length > 0 && (
            <table className="w-full border-collapse">
              <tbody>
                {lines.map((line, idx) => {
                  const rowCls =
                    line.change_type === "modified"
                      ? "bg-amber-500/10"
                      : line.change_type === "inserted"
                        ? "bg-emerald-500/10"
                        : line.change_type === "deleted"
                          ? "bg-red-500/10"
                          : "";
                  return (
                    <tr key={idx} className={`border-b border-tc-border/30 ${rowCls}`}>
                      <td className="w-10 select-none border-r border-tc-border/40 px-1.5 py-0.5 text-right text-[10px] text-tc-text-muted">
                        {line.line_number_left ?? ""}
                      </td>
                      <td className="w-1/2 whitespace-pre-wrap break-all border-r border-tc-border/40 px-2 py-0.5">
                        {line.left_content ?? ""}
                      </td>
                      <td className="w-10 select-none border-r border-tc-border/40 px-1.5 py-0.5 text-right text-[10px] text-tc-text-muted">
                        {line.line_number_right ?? ""}
                      </td>
                      <td className="w-1/2 whitespace-pre-wrap break-all px-2 py-0.5">
                        {line.right_content ?? ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
