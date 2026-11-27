import { useEffect, useState } from "react";
import { X, ArrowRight, ArrowLeft } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { isBinarySample, resolveFormat } from "@/lib/formats";
import { joinFsPath, readPathBytes, type FsPath } from "@/lib/fs";
import { decodeText } from "@/lib/text";
import { defaultTextOptions, diffText } from "@/lib/textDiff";
import type { SyncAction, SyncItem } from "@/lib/sync";
import type { DiffLine } from "@/types";

const MAX_PREVIEW_BYTES = 256 * 1024;

export interface SyncPreviewDiffModalProps {
  item: SyncItem;
  leftRoot: FsPath;
  rightRoot: FsPath;
  onSetAction: (action: SyncAction) => void;
  onClose: () => void;
}

export function SyncPreviewDiffModal({
  item,
  leftRoot,
  rightRoot,
  onSetAction,
  onClose,
}: SyncPreviewDiffModalProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [binaryNote, setBinaryNote] = useState<string | null>(null);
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
      setBinaryNote(null);
      setLines([]);
      try {
        const hasLeft = item.status !== "right-only";
        const hasRight = item.status !== "left-only";
        const lSize = item.leftSize ?? 0;
        const rSize = item.rightSize ?? 0;
        if (Math.max(lSize, rSize) > MAX_PREVIEW_BYTES) {
          if (!cancelled) {
            setBinaryNote(
              `File too large for inline preview (${formatBytes(Math.max(lSize, rSize))}).`
            );
            setLoading(false);
          }
          return;
        }
        const [lBytes, rBytes] = await Promise.all([
          hasLeft ? readPathBytes(joinFsPath(leftRoot, item.leftPath ?? item.path)) : Promise.resolve(new Uint8Array(0)),
          hasRight ? readPathBytes(joinFsPath(rightRoot, item.rightPath ?? item.path)) : Promise.resolve(new Uint8Array(0)),
        ]);
        if (cancelled) return;
        const fmt = resolveFormat({ path: item.path, sample: lBytes.byteLength > 0 ? lBytes : rBytes });
        if (
          isBinarySample(lBytes) ||
          isBinarySample(rBytes) ||
          fmt.view === "hex" ||
          fmt.view === "picture" ||
          fmt.view === "archive"
        ) {
          setBinaryNote(
            `Binary or media file (${fmt.label}). Left: ${formatBytes(lBytes.byteLength)}, Right: ${formatBytes(rBytes.byteLength)}.`
          );
          setLoading(false);
          return;
        }
        const lText = hasLeft ? decodeText(lBytes).text : "";
        const rText = hasRight ? decodeText(rBytes).text : "";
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
  }, [item, leftRoot, rightRoot]);

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-preview-diff-title"
        data-testid="sync-preview-diff-modal"
        className="flex max-h-[82vh] w-full max-w-4xl flex-col rounded-lg border border-bc-border bg-bc-panel shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-bc-border px-4 py-2.5">
          <div className="min-w-0">
            <h3 id="sync-preview-diff-title" className="truncate font-mono text-xs font-semibold text-bc-text">
              {item.path}
            </h3>
            <p className="text-[11px] text-bc-text-muted">{item.reason}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {item.status !== "right-only" && (
              <button
                type="button"
                onClick={() => {
                  onSetAction("copy-lr");
                  onClose();
                }}
                className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 text-xs font-medium text-bc-blue hover:bg-bc-blue/10"
              >
                <ArrowRight size={12} /> Copy L → R
              </button>
            )}
            {item.status !== "left-only" && (
              <button
                type="button"
                onClick={() => {
                  onSetAction("copy-rl");
                  onClose();
                }}
                className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 text-xs font-medium text-bc-blue hover:bg-bc-blue/10"
              >
                <ArrowLeft size={12} /> Copy R → L
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close diff preview"
              className="rounded p-1 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-bc-bg font-mono text-xs">
          {loading && (
            <div className="p-6 text-center text-bc-text-muted">Loading diff preview…</div>
          )}
          {error && (
            <div className="p-4 text-bc-error">{error}</div>
          )}
          {binaryNote && (
            <div className="p-6 text-center text-bc-text-muted">{binaryNote}</div>
          )}
          {!loading && !error && !binaryNote && lines.length === 0 && (
            <div className="p-6 text-center text-bc-text-muted">No line differences.</div>
          )}
          {!loading && !error && !binaryNote && lines.length > 0 && (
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
                    <tr key={idx} className={`border-b border-bc-border/30 ${rowCls}`}>
                      <td className="w-10 select-none border-r border-bc-border/40 px-1.5 py-0.5 text-right text-[10px] text-bc-text-muted">
                        {line.line_number_left ?? ""}
                      </td>
                      <td className="w-1/2 whitespace-pre-wrap break-all border-r border-bc-border/40 px-2 py-0.5">
                        {line.left_content ?? ""}
                      </td>
                      <td className="w-10 select-none border-r border-bc-border/40 px-1.5 py-0.5 text-right text-[10px] text-bc-text-muted">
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
