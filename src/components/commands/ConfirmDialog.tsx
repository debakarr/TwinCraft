import { useEffect, useRef } from "react";
import { clsx } from "clsx";
import { TriangleAlert } from "lucide-react";
import { tc } from "@/lib/commands";
import { useCommandStore } from "@/stores/commandStore";

/**
 * Themed, keyboard-accessible confirmation dialog backed by `confirmService`.
 * Replaces native `window.confirm` for destructive commands.
 */
export function ConfirmDialog() {
  const confirmState = useCommandStore((s) => s.confirmState);
  const setConfirmState = useCommandStore((s) => s.setConfirmState);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!confirmState) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    // Focus cancel by default for destructive actions to prevent accidental Enter confirmation.
    const target = confirmState.request.destructive ? cancelBtnRef.current : confirmBtnRef.current;
    requestAnimationFrame(() => target?.focus());

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const cur = useCommandStore.getState().confirmState;
        if (cur) {
          useCommandStore.getState().setConfirmState(null);
          cur.resolve(false);
        }
        return;
      }
      if (e.key === "Tab") {
        const focusables = [cancelBtnRef.current, confirmBtnRef.current].filter(
          (el): el is HTMLButtonElement => Boolean(el)
        );
        if (focusables.length < 2) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      const prev = openerRef.current;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
    };
  }, [confirmState]);

  if (!confirmState) return null;

  const { request, resolve } = confirmState;
  const finish = (confirmed: boolean) => {
    setConfirmState(null);
    resolve(confirmed);
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) finish(false);
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="command-confirm-title"
        aria-describedby="command-confirm-desc"
        data-testid="command-confirm-dialog"
        className="w-full max-w-md rounded-xl border border-tc-border bg-tc-panel p-5 text-tc-text shadow-2xl"
      >
        <div className="flex items-start gap-3">
          {request.destructive && (
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-tc-diff/15 text-tc-diff">
              <TriangleAlert size={16} aria-hidden="true" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h2 id="command-confirm-title" className="text-sm font-semibold">
              {request.title}
            </h2>
            <p id="command-confirm-desc" className="mt-1.5 text-xs leading-relaxed text-tc-text-muted">
              {request.message}
            </p>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelBtnRef}
            type="button"
            data-testid="command-confirm-cancel"
            onClick={() => finish(false)}
            className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-xs font-medium text-tc-text"
          >
            {request.cancelLabel ?? tc("commands.confirm.cancel", "Cancel")}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            data-testid="command-confirm-ok"
            onClick={() => finish(true)}
            className={clsx(
              "rounded-md px-3 py-1.5 text-xs font-semibold text-white transition-colors",
              request.destructive
                ? "bg-tc-diff hover:bg-tc-diff/90"
                : "bg-tc-blue hover:bg-tc-blue/90"
            )}
          >
            {request.confirmLabel ?? tc("commands.confirm.ok", "Confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
