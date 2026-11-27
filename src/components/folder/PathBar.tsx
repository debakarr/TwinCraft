import { useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  Folder,
  MoreHorizontal,
  Pencil,
  RefreshCw,
} from "lucide-react";
import { formatFsError, statPath, type FsPath } from "@/lib/fs";
import {
  buildBreadcrumbSegments,
  collapseBreadcrumbs,
  formatLogicalDisplayPath,
  resolveAddressInput,
} from "@/lib/folder";
import { BidiText, useT } from "@/lib/i18n";

export interface PathBarProps {
  side: "left" | "right";
  path: FsPath;
  baseRoot?: FsPath;
  canGoBack: boolean;
  canGoForward: boolean;
  canGoUp: boolean;
  focused?: boolean;
  loading?: boolean;
  /** Incrementing token to enter editable address mode (e.g. Mod+L). */
  editTrigger?: number;
  onBack: () => void;
  onForward: () => void;
  onUp: () => void;
  onRefresh: () => void;
  onNavigate: (nextPath: FsPath) => Promise<boolean> | boolean;
  onFocusPane?: () => void;
}

export function PathBar({
  side,
  path,
  baseRoot,
  canGoBack,
  canGoForward,
  canGoUp,
  focused = false,
  loading = false,
  editTrigger = 0,
  onBack,
  onForward,
  onUp,
  onRefresh,
  onNavigate,
  onFocusPane,
}: PathBarProps) {
  const tr = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [validating, setValidating] = useState(false);
  const [ellipsisOpen, setEllipsisOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const ellipsisRef = useRef<HTMLDivElement>(null);

  const logicalPath = useMemo(() => formatLogicalDisplayPath(path), [path]);
  const segments = useMemo(
    () => buildBreadcrumbSegments(path, baseRoot),
    [path, baseRoot]
  );
  const { first, collapsed, tail } = useMemo(
    () => collapseBreadcrumbs(segments, 3),
    [segments]
  );

  const enterEdit = () => {
    if (!path) return;
    setDraft(logicalPath);
    setInlineError(null);
    setEditing(true);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  useEffect(() => {
    if (editTrigger > 0 && path) {
      setDraft(logicalPath);
      setInlineError(null);
      setEditing(true);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editTrigger, path, logicalPath]);

  useEffect(() => {
    setEditing(false);
    setInlineError(null);
    setEllipsisOpen(false);
  }, [path]);

  useEffect(() => {
    if (!ellipsisOpen) return;
    const onDown = (e: MouseEvent) => {
      if (ellipsisRef.current && !ellipsisRef.current.contains(e.target as Node)) {
        setEllipsisOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEllipsisOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [ellipsisOpen]);

  const submitDraft = async () => {
    const resolved = resolveAddressInput(draft, path, baseRoot);
    if (!resolved.ok) {
      setInlineError(resolved.reason);
      return;
    }
    setValidating(true);
    setInlineError(null);
    try {
      const st = await statPath(resolved.path);
      if (st.kind !== "dir") {
        setInlineError(tr("folder.nav.notAFolder"));
        return;
      }
      const ok = await onNavigate(resolved.path);
      if (ok) {
        setEditing(false);
        setInlineError(null);
      }
    } catch (e) {
      setInlineError(formatFsError(e));
    } finally {
      setValidating(false);
    }
  };

  return (
    <div
      data-testid={`folder-pathbar-${side}`}
      onMouseDown={() => onFocusPane?.()}
      className={clsx(
        "flex flex-col border-b bg-bc-panel/80 text-xs",
        focused ? "border-b-bc-blue" : "border-b-bc-border"
      )}
    >
      <div className="flex h-7 items-center gap-1 px-1.5">
        <button
          type="button"
          data-testid={`folder-pathbar-back-${side}`}
          disabled={!canGoBack || loading}
          onClick={onBack}
          title={`${tr("folder.nav.back")} (Mod+[)`}
          aria-label={tr("folder.nav.back")}
          className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text disabled:opacity-35"
        >
          <ArrowLeft size={13} className="rtl-flip" />
        </button>
        <button
          type="button"
          data-testid={`folder-pathbar-forward-${side}`}
          disabled={!canGoForward || loading}
          onClick={onForward}
          title={`${tr("folder.nav.forward")} (Mod+])`}
          aria-label={tr("folder.nav.forward")}
          className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text disabled:opacity-35"
        >
          <ArrowRight size={13} className="rtl-flip" />
        </button>
        <button
          type="button"
          data-testid={`folder-pathbar-up-${side}`}
          disabled={!canGoUp || loading}
          onClick={onUp}
          title={`${tr("folder.nav.up")} (Mod+Up)`}
          aria-label={tr("folder.nav.up")}
          className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text disabled:opacity-35"
        >
          <ArrowUp size={13} />
        </button>
        <button
          type="button"
          data-testid={`folder-pathbar-refresh-${side}`}
          disabled={!path || loading}
          onClick={onRefresh}
          title={tr("folder.nav.refresh")}
          aria-label={tr("folder.nav.refresh")}
          className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text disabled:opacity-35"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : undefined} />
        </button>

        {editing ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              void submitDraft();
            }}
          >
            <input
              ref={inputRef}
              type="text"
              value={draft}
              disabled={validating}
              data-testid={`folder-address-input-${side}`}
              aria-label={tr("folder.nav.editPath")}
              onChange={(e) => {
                setDraft(e.target.value);
                if (inlineError) setInlineError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEditing(false);
                  setInlineError(null);
                }
              }}
              onBlur={() => {
                if (!inlineError && !validating) setEditing(false);
              }}
              className="min-w-0 flex-1 rounded border border-bc-blue bg-bc-bg px-2 py-0.5 font-mono text-xs text-bc-text outline-none"
              spellCheck={false}
            />
          </form>
        ) : (
          <nav
            aria-label={`${side} folder breadcrumbs`}
            title={logicalPath || undefined}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                enterEdit();
              }
            }}
            className="flex min-w-0 flex-1 cursor-text items-center gap-0.5 overflow-hidden rounded border border-transparent px-1 py-0.5 hover:border-bc-border/70 hover:bg-bc-bg/60"
          >
            {first && (
              <>
                {first.isCurrent ? (
                  <span
                    aria-current="location"
                    data-testid={`folder-breadcrumb-current-${side}`}
                    className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-medium text-bc-text"
                  >
                    <Folder size={12} className="shrink-0 text-bc-blue" />
                    <BidiText className="truncate">{first.label}</BidiText>
                  </span>
                ) : (
                  <button
                    type="button"
                    data-testid={`folder-breadcrumb-root-${side}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onNavigate(first.path);
                    }}
                    className="inline-flex min-w-0 shrink-0 items-center gap-1 rounded px-1 py-0.5 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
                  >
                    <Folder size={12} className="shrink-0 text-bc-blue" />
                    <BidiText className="truncate max-w-[140px]">{first.label}</BidiText>
                  </button>
                )}
              </>
            )}

            {collapsed.length > 0 && (
              <>
                <ChevronRight size={12} className="shrink-0 text-bc-text-muted" aria-hidden="true" />
                <div ref={ellipsisRef} className="relative shrink-0">
                  <button
                    type="button"
                    data-testid={`folder-breadcrumb-ellipsis-${side}`}
                    aria-expanded={ellipsisOpen}
                    aria-label="Collapsed path segments"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEllipsisOpen((o) => !o);
                    }}
                    className="inline-flex items-center rounded px-1 py-0.5 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
                  >
                    <MoreHorizontal size={12} />
                  </button>
                  {ellipsisOpen && (
                    <div
                      role="menu"
                      data-testid={`folder-breadcrumb-menu-${side}`}
                      className="absolute left-0 top-full z-40 mt-1 min-w-[160px] rounded-md border border-bc-border bg-bc-panel py-1 shadow-lg"
                    >
                      {collapsed.map((seg) => (
                        <button
                          key={seg.path}
                          type="button"
                          role="menuitem"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEllipsisOpen(false);
                            void onNavigate(seg.path);
                          }}
                          className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-xs text-bc-text hover:bg-bc-bg"
                        >
                          <Folder size={12} className="shrink-0 text-bc-text-muted" />
                          <BidiText className="truncate">{seg.label}</BidiText>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {tail.map((seg) => (
              <span key={seg.path} className="inline-flex min-w-0 items-center gap-0.5">
                <ChevronRight size={12} className="shrink-0 text-bc-text-muted" aria-hidden="true" />
                {seg.isCurrent ? (
                  <span
                    aria-current="location"
                    data-testid={`folder-breadcrumb-current-${side}`}
                    className="truncate rounded px-1 py-0.5 font-medium text-bc-text"
                  >
                    <BidiText>{seg.label}</BidiText>
                  </span>
                ) : (
                  <button
                    type="button"
                    data-testid={`folder-breadcrumb-seg-${side}-${seg.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onNavigate(seg.path);
                    }}
                    className="truncate rounded px-1 py-0.5 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
                  >
                    <BidiText>{seg.label}</BidiText>
                  </button>
                )}
              </span>
            ))}
          </nav>
        )}

        {!editing && path && (
          <button
            type="button"
            data-testid={`folder-pathbar-edit-${side}`}
            onClick={enterEdit}
            title={`${tr("folder.nav.editPath")} (Mod+L)`}
            aria-label={tr("folder.nav.editPath")}
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text"
          >
            <Pencil size={11} />
          </button>
        )}
      </div>

      {inlineError && (
        <div
          role="alert"
          data-testid={`folder-pathbar-error-${side}`}
          className="border-t border-bc-diff/30 bg-bc-diff/10 px-2.5 py-1 text-[11px] text-bc-diff"
        >
          {inlineError}
        </div>
      )}
    </div>
  );
}
