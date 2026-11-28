import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { useT } from "@/lib/i18n";

interface DialogFrameProps {
  titleId: string;
  title: string;
  testId: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}

/**
 * Shared modal chrome for Help dialogs: Escape closes, focus returns to the
 * element that opened the dialog, and the backdrop closes on click.
 */
export function DialogFrame({ titleId, title, testId, onClose, children, wide }: DialogFrameProps) {
  const tr = useT();
  const returnFocus = useRef<Element | null>(null);

  useEffect(() => {
    returnFocus.current = document.activeElement;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (returnFocus.current instanceof HTMLElement) returnFocus.current.focus();
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[88vh] w-full flex-col overflow-hidden rounded-xl border border-tc-border bg-tc-panel text-tc-text shadow-2xl ${wide ? "max-w-4xl" : "max-w-lg"}`}
      >
        <div className="flex items-center justify-between border-b border-tc-border px-5 py-3">
          <h2 id={titleId} className="text-base font-semibold">
            {title}
          </h2>
          <button
            type="button"
            data-testid={`${testId}-close`}
            onClick={onClose}
            aria-label={tr("help.common.close")}
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
