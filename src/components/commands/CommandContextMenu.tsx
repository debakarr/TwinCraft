import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { Check } from "lucide-react";
import {
  buildContextMenuModel,
  commandRegistry,
  type CommandContext,
  type ContextMenuSurface,
} from "@/lib/commands";
import {
  buildCurrentCommandContext,
  ensureAppCommandsWired,
  executeAppCommand,
  useCommandStore,
} from "@/stores/commandStore";
import { CommandIcon } from "./CommandIcon";
import { useCommandRegistryRevision, useKeybindingOverrides } from "./hooks";

export interface ContextMenuExtraItem {
  id: string;
  label: string;
  iconNode?: React.ReactNode;
  disabled?: boolean;
  disabledReason?: string;
  sectionTitle?: string;
  onSelect: () => void;
}

export interface CommandContextMenuProps {
  surface: ContextMenuSurface;
  x: number;
  y: number;
  /** Optional header label (e.g. "File: foo.ts"). */
  header?: React.ReactNode;
  /** Context overrides for this menu target (e.g. hasTargetEntry, targetEntryIsDirectory). */
  contextPatch?: Partial<CommandContext>;
  /** Args forwarded to executed commands (e.g. target entry). */
  commandArgs?: Record<string, unknown>;
  /** Optional dynamic extra items rendered before registry items (e.g. "Open in <View>"). */
  extraItems?: readonly ContextMenuExtraItem[];
  onClose: () => void;
}

/**
 * Clamp and flip context menu coordinates so it never overflows viewport edges.
 */
export function clampContextMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8
): { left: number; top: number } {
  let left = x;
  let top = y;
  if (left + menuWidth > viewportWidth - margin) {
    left = Math.max(margin, x - menuWidth);
  }
  if (top + menuHeight > viewportHeight - margin) {
    top = Math.max(margin, y - menuHeight);
  }
  left = Math.max(margin, Math.min(left, Math.max(margin, viewportWidth - menuWidth - margin)));
  top = Math.max(margin, Math.min(top, Math.max(margin, viewportHeight - menuHeight - margin)));
  return { left, top };
}

/**
 * Registry-driven context menu with viewport clamping/flipping, keyboard navigation,
 * shortcut display, and disabled reason tooltips/descriptions.
 */
export function CommandContextMenu({
  surface,
  x,
  y,
  header,
  contextPatch,
  commandArgs,
  extraItems,
  onClose,
}: CommandContextMenuProps) {
  const revision = useCommandRegistryRevision();
  const overrides = useKeybindingOverrides();
  const viewContextPatch = useCommandStore((s) => s.viewContextPatch);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [pos, setPos] = useState({ left: x, top: y });
  const [focusIdx, setFocusIdx] = useState(0);

  useEffect(() => {
    ensureAppCommandsWired();
  }, []);

  const registryItems = useMemo(() => {
    const baseCtx = buildCurrentCommandContext(commandArgs);
    const ctx: CommandContext = contextPatch ? { ...baseCtx, ...contextPatch } : baseCtx;
    return buildContextMenuModel(commandRegistry, surface, ctx, overrides);
  }, [surface, revision, overrides, viewContextPatch, contextPatch, commandArgs]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clamped = clampContextMenuPosition(
      x,
      y,
      rect.width || 220,
      rect.height || 180,
      window.innerWidth,
      window.innerHeight
    );
    setPos(clamped);
  }, [x, y, registryItems.length, extraItems?.length]);

  useEffect(() => {
    requestAnimationFrame(() => {
      const firstEnabled = itemRefs.current.find((el) => el && !el.disabled);
      if (firstEnabled) {
        firstEnabled.focus();
      } else {
        menuRef.current?.focus();
      }
    });
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const totalInteractive = (extraItems?.length ?? 0) + registryItems.length;

  const moveFocus = (next: number) => {
    if (totalInteractive === 0) return;
    const idx = (next + totalInteractive) % totalInteractive;
    setFocusIdx(idx);
    itemRefs.current[idx]?.focus();
  };

  let cursor = -1;
  itemRefs.current = [];
  let lastExtraSection: string | undefined;

  return (
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={`${surface} context menu`}
      data-testid="command-context-menu"
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          moveFocus(focusIdx + 1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          moveFocus(focusIdx - 1);
        } else if (e.key === "Home") {
          e.preventDefault();
          moveFocus(0);
        } else if (e.key === "End") {
          e.preventDefault();
          moveFocus(totalInteractive - 1);
        }
      }}
      className="fixed z-50 max-h-[calc(100vh-16px)] min-w-[215px] overflow-y-auto rounded-md border border-dv-border bg-dv-panel py-1 text-sm shadow-xl"
    >
      {header && (
        <>
          <div className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-dv-text-muted">
            {header}
          </div>
          <div role="separator" className="my-1 border-t border-dv-border" />
        </>
      )}

      {extraItems && extraItems.length > 0 && (
        <>
          {extraItems.map((extra) => {
            cursor++;
            const idx = cursor;
            const showHeader = extra.sectionTitle && extra.sectionTitle !== lastExtraSection;
            lastExtraSection = extra.sectionTitle;
            return (
              <div key={extra.id}>
                {showHeader && (
                  <div className="px-3 py-1 text-[11px] font-medium text-dv-text-muted">
                    {extra.sectionTitle}
                  </div>
                )}
                <button
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="menuitem"
                  disabled={extra.disabled}
                  aria-disabled={extra.disabled || undefined}
                  aria-description={extra.disabledReason}
                  tabIndex={idx === focusIdx ? 0 : -1}
                  onFocus={() => setFocusIdx(idx)}
                  onClick={() => {
                    if (extra.disabled) return;
                    onClose();
                    extra.onSelect();
                  }}
                  className={clsx(
                    "flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg focus:bg-dv-blue/10 focus:outline-none",
                    extra.sectionTitle && "pl-6",
                    extra.disabled && "cursor-not-allowed opacity-50"
                  )}
                >
                  {extra.iconNode}
                  <span className="truncate">{extra.label}</span>
                </button>
              </div>
            );
          })}
          {registryItems.length > 0 && (
            <div role="separator" className="my-1 border-t border-dv-border" />
          )}
        </>
      )}

      {registryItems.map((item) => {
        cursor++;
        const idx = cursor;
        const hasCheck = item.checked !== undefined;
        return (
          <div key={item.id}>
            {item.separatorBefore && (
              <div role="separator" className="my-1 border-t border-dv-border" />
            )}
            <button
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              role={hasCheck ? "menuitemcheckbox" : "menuitem"}
              aria-checked={hasCheck ? item.checked : undefined}
              aria-disabled={!item.enabled || undefined}
              aria-description={item.disabledReason}
              disabled={!item.enabled}
              tabIndex={idx === focusIdx ? 0 : -1}
              data-testid={`context-menu-item-${item.commandId}`}
              title={item.disabledReason ?? item.label}
              onFocus={() => setFocusIdx(idx)}
              onClick={() => {
                if (!item.enabled) return;
                onClose();
                void executeAppCommand(item.commandId, commandArgs);
              }}
              className={clsx(
                "flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-dv-bg focus:bg-dv-blue/10 focus:outline-none",
                item.enabled ? "text-dv-text" : "cursor-not-allowed text-dv-text-muted opacity-55"
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                {item.checked ? (
                  <Check size={13} className="shrink-0 text-dv-blue" aria-hidden="true" />
                ) : (
                  <CommandIcon name={item.icon} size={14} className="shrink-0 text-dv-text-muted" />
                )}
                <span className="truncate">{item.label}</span>
              </span>
              {item.shortcutDisplay && (
                <kbd
                  aria-label={item.shortcutScreenReader}
                  className="shrink-0 font-mono text-[10px] text-dv-text-muted"
                >
                  {item.shortcutDisplay}
                </kbd>
              )}
            </button>
          </div>
        );
      })}
    </div>
  );
}
