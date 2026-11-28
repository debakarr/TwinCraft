import { useCallback, useId, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  ChevronDown,
  FileText,
  FolderOpen,
  History,
  Info,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  filterRecentPaths,
  formatCompareMessage,
  listOverrideFormats,
  type CompareSlot,
  type RecentPathEntry,
  type SlotDetection,
  type ValidationIssue,
} from "@/lib/compare";
import { pickFile, pickFolder } from "@/lib/api";
import { displayName, isStoredKey } from "@/lib/fileStore";
import { ephemeralDisplayName, isEphemeralKey } from "@/lib/search";

export interface SlotInputRowProps {
  slot: CompareSlot;
  label: string;
  required?: boolean;
  expectedKind: "file" | "folder";
  value: string;
  onChange: (nextPath: string, opts?: { immediate?: boolean; displayName?: string }) => void;
  detection?: SlotDetection;
  issues: readonly ValidationIssue[];
  recentEntries: readonly RecentPathEntry[];
  onClearRecent: () => void;
  onInspect?: () => void;
  selectedFormatId?: string;
  onOverrideFormat?: (formatId: string | undefined) => void;
  onCompareFoldersInstead?: () => void;
  onOverrideUnsupportedAsText?: () => void;
  suggestion?: { path: string; displayName: string; reason: string } | null;
  onAcceptSuggestion?: (path: string, displayName: string) => void;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onEnterSubmit?: (modKey: boolean) => void;
  testIdPrefix?: string;
}

export function SlotInputRow({
  slot,
  label,
  required = true,
  expectedKind,
  value,
  onChange,
  detection,
  issues,
  recentEntries,
  onClearRecent,
  onInspect,
  selectedFormatId,
  onOverrideFormat,
  onCompareFoldersInstead,
  onOverrideUnsupportedAsText,
  suggestion,
  onAcceptSuggestion,
  inputRef,
  onEnterSubmit,
  testIdPrefix = "compare",
}: SlotInputRowProps) {
  const inputId = useId();
  const messageId = useId();
  const listboxId = useId();
  const [focused, setFocused] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [formatMenuOpen, setFormatMenuOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const displayValue = useMemo(() => {
    if (!value) return "";
    if (isEphemeralKey(value)) return ephemeralDisplayName(value);
    if (isStoredKey(value)) return displayName(value);
    return value;
  }, [value]);

  const filteredRecent = useMemo(
    () => filterRecentPaths(recentEntries, isStoredKey(value) ? "" : value),
    [recentEntries, value]
  );

  const formats = useMemo(() => listOverrideFormats(), []);

  const primaryError = issues.find((i) => i.severity === "error");
  const primaryWarning = !primaryError ? issues.find((i) => i.severity === "warning") : undefined;
  const primaryIssue = primaryError ?? primaryWarning;
  const hasError = Boolean(primaryError);

  const handleBrowse = useCallback(async () => {
    const picked =
      expectedKind === "folder"
        ? await pickFolder(`Select ${label.toLowerCase()} folder`)
        : await pickFile(`Select ${label.toLowerCase()} file`);
    if (picked) {
      onChange(picked, { immediate: true });
      setRecentOpen(false);
    }
  }, [expectedKind, label, onChange]);

  const handleSelectRecent = useCallback(
    (entry: RecentPathEntry) => {
      onChange(entry.path, { immediate: true, displayName: entry.displayName });
      setRecentOpen(false);
      setActiveIndex(-1);
    },
    [onChange]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      if (filteredRecent.length > 0) {
        e.preventDefault();
        setRecentOpen(true);
        setActiveIndex((prev) => (prev + 1) % filteredRecent.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      if (recentOpen && filteredRecent.length > 0) {
        e.preventDefault();
        setActiveIndex((prev) => (prev <= 0 ? filteredRecent.length - 1 : prev - 1));
      }
      return;
    }
    if (e.key === "Escape" && recentOpen) {
      e.preventDefault();
      e.stopPropagation();
      setRecentOpen(false);
      setActiveIndex(-1);
      return;
    }
    if (e.key === "Enter") {
      if (recentOpen && activeIndex >= 0 && activeIndex < filteredRecent.length) {
        e.preventDefault();
        handleSelectRecent(filteredRecent[activeIndex]);
        return;
      }
      if (onEnterSubmit) {
        e.preventDefault();
        onEnterSubmit(e.metaKey || e.ctrlKey);
      }
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const customPath =
      e.dataTransfer.getData("application/x-twincraft-path") ||
      e.dataTransfer.getData("text/uri-list") ||
      e.dataTransfer.getData("text/plain");
    if (customPath && customPath.trim()) {
      const firstLine = customPath
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#"));
      if (firstLine) {
        onChange(firstLine, { immediate: true });
      }
    }
  };

  const isDeadStored = primaryIssue?.code === "not-found" && Boolean(primaryIssue.values?.deadStoredKey);
  const isWrongKindFolderInFiles =
    primaryIssue?.code === "wrong-kind" && expectedKind === "file" && Boolean(onCompareFoldersInstead);
  const isUnsupportedText =
    primaryIssue?.code === "unsupported" &&
    Boolean(primaryIssue.values?.likelyText) &&
    Boolean(onOverrideUnsupportedAsText);
  const isPermission = primaryIssue?.code === "permission";

  return (
    <div
      data-testid={`${testIdPrefix}-row-${slot}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className={clsx(
        "relative flex flex-col gap-1 rounded-lg transition-colors",
        dragOver && "ring-2 ring-tc-blue/60 bg-tc-blue/5"
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label
          htmlFor={inputId}
          className="flex items-center gap-1 text-xs font-medium text-tc-text select-none"
        >
          <span>{label}</span>
          {required && (
            <span aria-hidden="true" className="text-tc-diff">
              *
            </span>
          )}
        </label>

        {detection && value.trim().length > 0 && (
          <div className="relative flex items-center gap-1.5">
            {expectedKind === "file" && onOverrideFormat ? (
              <button
                type="button"
                data-testid={`${testIdPrefix}-badge-${slot}`}
                onClick={() => setFormatMenuOpen((o) => !o)}
                aria-expanded={formatMenuOpen}
                title="Detected format — click to override"
                className="inline-flex items-center gap-1 rounded-full border border-tc-border bg-tc-bg px-2 py-0.5 text-[11px] font-medium text-tc-text-muted hover:border-tc-blue hover:text-tc-text"
              >
                <span className="max-w-[180px] truncate">{detection.badgeLabel}</span>
                <ChevronDown size={11} />
              </button>
            ) : (
              <span
                data-testid={`${testIdPrefix}-badge-${slot}`}
                className="inline-flex items-center rounded-full border border-tc-border bg-tc-bg px-2 py-0.5 text-[11px] font-medium text-tc-text-muted"
              >
                {detection.badgeLabel}
              </span>
            )}

            {formatMenuOpen && onOverrideFormat && (
              <div
                role="menu"
                data-testid={`${testIdPrefix}-format-menu-${slot}`}
                className="absolute right-0 top-full z-30 mt-1 max-h-56 w-56 overflow-y-auto rounded-lg border border-tc-border bg-tc-panel py-1 shadow-xl"
              >
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={!selectedFormatId}
                  onClick={() => {
                    onOverrideFormat(undefined);
                    setFormatMenuOpen(false);
                  }}
                  className={clsx(
                    "flex w-full items-center justify-between px-3 py-1.5 text-left text-xs hover:bg-tc-bg",
                    !selectedFormatId ? "font-semibold text-tc-blue" : "text-tc-text"
                  )}
                >
                  <span>Auto-detect</span>
                </button>
                <div className="my-1 border-t border-tc-border" />
                {formats.map((fmt) => (
                  <button
                    key={fmt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selectedFormatId === fmt.id}
                    onClick={() => {
                      onOverrideFormat(fmt.id);
                      setFormatMenuOpen(false);
                    }}
                    className={clsx(
                      "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs hover:bg-tc-bg",
                      selectedFormatId === fmt.id ? "font-semibold text-tc-blue" : "text-tc-text"
                    )}
                  >
                    <span className="truncate">{fmt.label}</span>
                    <span className="shrink-0 text-[10px] text-tc-text-muted">{fmt.view}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div
        className={clsx(
          "flex items-center gap-1 rounded-md border bg-tc-bg px-2 py-1.5 transition-colors",
          hasError
            ? "border-tc-diff ring-1 ring-tc-diff/25"
            : primaryWarning
              ? "border-amber-500/70"
              : focused
                ? "border-tc-blue ring-1 ring-tc-blue/25"
                : "border-tc-border"
        )}
      >
        {expectedKind === "folder" ? (
          <FolderOpen size={14} className="shrink-0 text-tc-text-muted" aria-hidden="true" />
        ) : (
          <FileText size={14} className="shrink-0 text-tc-text-muted" aria-hidden="true" />
        )}

        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          dir="auto"
          data-testid={`${testIdPrefix}-input-${slot}`}
          value={displayValue}
          onChange={(e) => {
            onChange(e.target.value, { immediate: false });
            if (recentEntries.length > 0) setRecentOpen(true);
          }}
          onFocus={() => {
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
            setFocused(true);
          }}
          onBlur={() => {
            setFocused(false);
            blurTimerRef.current = setTimeout(() => {
              setRecentOpen(false);
              setActiveIndex(-1);
            }, 140);
          }}
          onKeyDown={handleKeyDown}
          placeholder={`Enter ${expectedKind} path or browse…`}
          spellCheck={false}
          aria-required={required}
          aria-invalid={hasError ? "true" : undefined}
          aria-describedby={primaryIssue ? messageId : undefined}
          aria-autocomplete="list"
          aria-controls={recentOpen ? listboxId : undefined}
          aria-expanded={recentOpen}
          aria-activedescendant={
            recentOpen && activeIndex >= 0 && activeIndex < filteredRecent.length
              ? `${listboxId}-opt-${activeIndex}`
              : undefined
          }
          className="min-w-0 flex-1 bg-transparent text-sm text-tc-text outline-none placeholder:text-tc-text-muted"
        />

        {recentEntries.length > 0 && (
          <button
            type="button"
            data-testid={`${testIdPrefix}-recent-btn-${slot}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setRecentOpen((o) => !o)}
            aria-label={`Recent ${label.toLowerCase()} paths`}
            aria-expanded={recentOpen}
            title="Recent paths"
            className="toolbar-btn shrink-0 rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <History size={14} />
          </button>
        )}

        {onInspect && value.trim().length > 0 && (
          <button
            type="button"
            data-testid={`${testIdPrefix}-slot-info-${slot}`}
            onClick={onInspect}
            aria-label={`Inspect ${label.toLowerCase()} file info`}
            title="File Info"
            className="toolbar-btn shrink-0 rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <Info size={14} />
          </button>
        )}

        <button
          type="button"
          data-testid={`${testIdPrefix}-browse-${slot}`}
          onClick={() => void handleBrowse()}
          className="toolbar-btn shrink-0 rounded px-1.5 py-0.5 text-tc-text-muted hover:text-tc-text"
          title="Browse..."
        >
          <FolderOpen size={14} />
        </button>
      </div>

      {/* Recent paths autocomplete listbox */}
      {recentOpen && filteredRecent.length > 0 && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={`Recent ${label.toLowerCase()} paths`}
          data-testid={`${testIdPrefix}-recent-list-${slot}`}
          className="absolute left-0 right-0 top-[58px] z-30 max-h-56 overflow-y-auto rounded-lg border border-tc-border bg-tc-panel py-1 shadow-xl"
        >
          {filteredRecent.map((entry, idx) => (
            <button
              key={entry.path}
              id={`${listboxId}-opt-${idx}`}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              onMouseDown={(e) => {
                e.preventDefault();
                handleSelectRecent(entry);
              }}
              className={clsx(
                "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs",
                idx === activeIndex ? "bg-tc-blue/15 text-tc-text" : "hover:bg-tc-bg text-tc-text"
              )}
            >
              <span dir="auto" className="truncate font-medium">
                {entry.displayName}
              </span>
              <span dir="auto" className="max-w-[55%] truncate font-mono text-[10px] text-tc-text-muted">
                {entry.path}
              </span>
            </button>
          ))}
          <div className="my-1 border-t border-tc-border" />
          <button
            type="button"
            data-testid={`${testIdPrefix}-recent-clear-${slot}`}
            onMouseDown={(e) => {
              e.preventDefault();
              onClearRecent();
              setRecentOpen(false);
            }}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-tc-text-muted hover:bg-tc-bg hover:text-tc-diff"
          >
            <Trash2 size={12} /> Clear recent {label.toLowerCase()} paths
          </button>
        </div>
      )}

      {/* Counterpart suggestion chip */}
      {suggestion && !value.trim() && onAcceptSuggestion && (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid={`${testIdPrefix}-suggest-${slot}`}
            onClick={() => onAcceptSuggestion(suggestion.path, suggestion.displayName)}
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-tc-blue/30 bg-tc-blue/5 px-2 py-0.5 text-[11px] text-tc-blue hover:bg-tc-blue/10"
          >
            <Sparkles size={11} className="shrink-0" />
            <span className="truncate">
              Use {suggestion.displayName} ({suggestion.reason})
            </span>
          </button>
        </div>
      )}

      {/* Inline validation message & actionable recovery */}
      {primaryIssue && (
        <div
          id={messageId}
          role={hasError ? "alert" : "status"}
          data-testid={`${testIdPrefix}-validation-${slot}`}
          data-validation-code={primaryIssue.code}
          className={clsx(
            "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs",
            hasError ? "text-tc-diff" : "text-amber-700 dark:text-amber-300"
          )}
        >
          <span className="inline-flex items-center gap-1">
            {hasError ? (
              <XCircle size={12} className="shrink-0" aria-hidden="true" />
            ) : (
              <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
            )}
            <span>{formatCompareMessage(primaryIssue.messageKey, primaryIssue.values)}</span>
          </span>

          {isWrongKindFolderInFiles && (
            <button
              type="button"
              data-testid={`${testIdPrefix}-switch-folders-btn`}
              onClick={onCompareFoldersInstead}
              className="font-medium text-tc-blue underline hover:no-underline"
            >
              {formatCompareMessage("compare.action.compareFoldersInstead")}
            </button>
          )}

          {isUnsupportedText && (
            <button
              type="button"
              data-testid={`${testIdPrefix}-override-text-btn-${slot}`}
              onClick={onOverrideUnsupportedAsText}
              title={formatCompareMessage("compare.action.compareAsTextRisk")}
              className="font-medium text-tc-blue underline hover:no-underline"
            >
              Compare as text (may not render cleanly)
            </button>
          )}

          {isDeadStored && (
            <button
              type="button"
              data-testid={`${testIdPrefix}-pick-again-btn-${slot}`}
              onClick={() => void handleBrowse()}
              className="font-medium text-tc-blue underline hover:no-underline"
            >
              {formatCompareMessage("compare.action.pickAgain")}
            </button>
          )}

          {isPermission && (
            <button
              type="button"
              onClick={() => void handleBrowse()}
              className="font-medium text-tc-blue underline hover:no-underline"
            >
              {formatCompareMessage("compare.action.chooseAnother")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
