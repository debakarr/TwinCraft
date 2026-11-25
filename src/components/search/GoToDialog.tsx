import { useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { CornerDownLeft, X } from "lucide-react";
import {
  parseGoToInput,
  resolveGoToTarget,
  type SearchDocuments,
  type SearchPane,
} from "@/lib/search";

export interface GoToDialogProps {
  docs: SearchDocuments;
  availablePanes: SearchPane[];
  defaultPane: SearchPane;
  onJump: (pane: SearchPane, line: number, column: number) => void;
  onClose: () => void;
}

const PANE_LABEL: Record<SearchPane, string> = {
  left: "Left",
  right: "Right",
  output: "Output",
};

export function GoToDialog({
  docs,
  availablePanes,
  defaultPane,
  onJump,
  onClose,
}: GoToDialogProps) {
  const [pane, setPane] = useState<SearchPane>(
    availablePanes.includes(defaultPane) ? defaultPane : availablePanes[0] ?? "left"
  );
  const [raw, setRaw] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const currentDoc = docs[pane] ?? "";

  const resolution = useMemo(() => {
    if (!raw.trim()) return null;
    const parsed = parseGoToInput(raw);
    if ("error" in parsed) return { error: parsed.error };
    return { target: resolveGoToTarget(currentDoc, parsed) };
  }, [raw, currentDoc]);

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!resolution || "error" in resolution) return;
    onJump(pane, resolution.target.line, resolution.target.column);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      role="dialog"
      aria-label="Go to line"
      data-testid="goto-dialog"
      className="shrink-0 border-b border-bc-border bg-bc-panel px-3 py-2 text-xs shadow-xs"
    >
      <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-bc-text-muted">Go to</span>

        {availablePanes.length > 1 && (
          <div
            className="flex items-center rounded border border-bc-border bg-bc-bg p-0.5"
            role="group"
            aria-label="Target pane"
          >
            {availablePanes.map((p) => (
              <button
                key={p}
                type="button"
                aria-pressed={pane === p}
                data-testid={`goto-pane-${p}`}
                onClick={() => setPane(p)}
                className={clsx(
                  "rounded px-1.5 py-0.5 text-[11px] font-medium",
                  pane === p ? "bg-bc-blue text-white" : "text-bc-text-muted hover:text-bc-text"
                )}
              >
                {PANE_LABEL[p]}
              </button>
            ))}
          </div>
        )}

        <input
          ref={inputRef}
          type="text"
          aria-label="Go to line and column"
          data-testid="goto-input"
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="line, line:col, L123, or 123,45"
          spellCheck={false}
          className={clsx(
            "w-56 rounded border bg-bc-bg px-2 py-1 font-mono text-xs text-bc-text outline-none placeholder:font-sans placeholder:text-bc-text-muted",
            resolution && "error" in resolution
              ? "border-bc-diff ring-1 ring-bc-diff"
              : "border-bc-border focus:border-bc-blue"
          )}
        />

        <button
          type="submit"
          disabled={!resolution || "error" in resolution}
          data-testid="goto-submit"
          className="btn-primary inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-semibold text-white"
        >
          <CornerDownLeft size={12} /> Go
        </button>

        {/* Live plain-text line preview (never innerHTML) */}
        {resolution && "target" in resolution && resolution.target && (
          <div
            data-testid="goto-preview"
            className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-[11px] text-bc-text-muted"
          >
            <span className="shrink-0 font-mono text-bc-text">
              Ln {resolution.target.line}, Col {resolution.target.column} / {resolution.target.totalLines}
            </span>
            <code className="truncate rounded bg-bc-bg px-1.5 py-0.5 font-mono text-bc-text">
              {resolution.target.lineText || "(empty line)"}
            </code>
          </div>
        )}

        {resolution && "error" in resolution && (
          <span role="alert" data-testid="goto-error" className="text-[11px] text-bc-diff">
            {resolution.error}
          </span>
        )}

        <button
          type="button"
          onClick={onClose}
          aria-label="Close go to dialog"
          title="Close (Escape)"
          className="toolbar-btn ml-auto rounded p-1 text-bc-text-muted hover:text-bc-text"
        >
          <X size={14} />
        </button>
      </form>
    </div>
  );
}
