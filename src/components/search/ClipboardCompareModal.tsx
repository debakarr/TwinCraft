import { useEffect, useRef, useState } from "react";
import { ClipboardPaste, X } from "lucide-react";

export interface ClipboardCompareModalProps {
  message: string;
  targetDescription?: string;
  onConfirm: (pastedText: string) => void;
  onClose: () => void;
}

export function ClipboardCompareModal({
  message,
  targetDescription,
  onConfirm,
  onClose,
}: ClipboardCompareModalProps) {
  const [text, setText] = useState("");
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    areaRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Paste into a new session"
      data-testid="clipboard-fallback-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div className="w-full max-w-lg rounded-xl border border-bc-border bg-bc-panel p-4 text-sm text-bc-text shadow-2xl">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <ClipboardPaste size={16} className="text-bc-blue" />
            Paste into a new session
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close clipboard dialog"
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text"
          >
            <X size={15} />
          </button>
        </div>

        <p data-testid="clipboard-fallback-message" className="mb-3 text-xs text-bc-text-muted">
          {message}
        </p>

        {targetDescription && (
          <p className="mb-2 text-xs text-bc-text-muted">
            Comparing pasted text against <strong className="text-bc-text">{targetDescription}</strong>.
          </p>
        )}

        <textarea
          ref={areaRef}
          aria-label="Paste text to compare"
          data-testid="clipboard-fallback-textarea"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Press Ctrl+V / Cmd+V to paste clipboard text here (held in memory only, never saved to disk or storage)…"
          rows={8}
          spellCheck={false}
          className="w-full rounded-md border border-bc-border bg-bc-bg p-2 font-mono text-xs text-bc-text outline-none focus:border-bc-blue"
        />

        <div className="mt-3 flex items-center justify-between">
          <span className="text-[11px] text-bc-text-muted">
            Held in memory only — never persisted.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-bc-border px-3 py-1.5 text-xs font-medium text-bc-text hover:bg-bc-bg"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="clipboard-fallback-submit"
              onClick={() => onConfirm(text)}
              className="btn-primary rounded-md px-3 py-1.5 text-xs font-semibold text-white"
            >
              Compare Pasted Text
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
