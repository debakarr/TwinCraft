import { useState, useRef, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { clsx } from "clsx";

export interface TakeBothMenuProps {
  leftLines: readonly string[];
  rightLines: readonly string[];
  disabled?: boolean;
  disabledReason?: string;
  label?: string;
  buttonClassName?: string;
  onSelect: (order: "left-right" | "right-left") => void;
}

function previewLines(first: readonly string[], second: readonly string[]): string {
  const combined = [...first, ...second];
  if (combined.length === 0) return "(empty)";
  const head = combined.slice(0, 3).map((l) => (l.length > 48 ? `${l.slice(0, 47)}…` : l));
  return combined.length > 3 ? `${head.join("\n")}\n… (+${combined.length - 3} more)` : head.join("\n");
}

/**
 * Explicit-order "Take Both" button + portal popover previewing Left-then-Right vs Right-then-Left.
 * Uses a fixed portal so it is never clipped by virtualized row `contain: strict` layers.
 */
export function TakeBothMenu({
  leftLines,
  rightLines,
  disabled = false,
  disabledReason,
  label = "Take Both",
  buttonClassName,
  onSelect,
}: TakeBothMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const computePos = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = 288;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow < 220 ? Math.max(8, rect.top - 208) : rect.bottom + 4;
    setPos({ top, left });
  }, []);

  useEffect(() => {
    if (!open) return;
    computePos();
    const onDocDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (buttonRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onScrollOrResize = () => computePos();
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, computePos]);

  const menu =
    open && !disabled && pos && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            role="menu"
            data-testid="take-both-menu"
            style={{ position: "fixed", top: pos.top, left: pos.left, width: 288 }}
            onClick={(e) => e.stopPropagation()}
            className="z-50 rounded-md border border-bc-border bg-bc-panel p-1.5 shadow-xl text-left"
          >
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-bc-text-muted">
              Choose combined order
            </div>
            <button
              type="button"
              role="menuitem"
              data-testid="take-both-left-right"
              onClick={() => {
                setOpen(false);
                onSelect("left-right");
              }}
              className="w-full rounded px-2 py-1.5 text-left hover:bg-bc-bg transition-colors"
            >
              <div className="text-xs font-medium text-bc-text">Left then Right (default)</div>
              <pre className="mt-0.5 max-h-16 overflow-hidden rounded bg-bc-bg/80 p-1 text-[10px] text-bc-text-muted font-mono whitespace-pre-wrap">
                {previewLines(leftLines, rightLines)}
              </pre>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="take-both-right-left"
              onClick={() => {
                setOpen(false);
                onSelect("right-left");
              }}
              className="mt-1 w-full rounded px-2 py-1.5 text-left hover:bg-bc-bg transition-colors"
            >
              <div className="text-xs font-medium text-bc-text">Right then Left</div>
              <pre className="mt-0.5 max-h-16 overflow-hidden rounded bg-bc-bg/80 p-1 text-[10px] text-bc-text-muted font-mono whitespace-pre-wrap">
                {previewLines(rightLines, leftLines)}
              </pre>
            </button>
          </div>,
          document.body
        )
      : null;

  return (
    <div className="relative inline-flex">
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        title={disabled ? disabledReason : "Take Both (choose order)"}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          if (!disabled) setOpen((v) => !v);
        }}
        className={clsx(
          "toolbar-btn inline-flex items-center gap-0.5 rounded px-2 py-0.5 text-xs border border-bc-border hover:border-bc-blue disabled:opacity-40 disabled:cursor-not-allowed",
          buttonClassName
        )}
      >
        {label}
        <ChevronDown size={11} />
      </button>
      {menu}
    </div>
  );
}
