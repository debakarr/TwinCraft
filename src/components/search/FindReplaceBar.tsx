import { useEffect, useRef, useState } from "react";
import { FormattedMessage, formatList, t, useT, type MessageKey } from "@/lib/i18n";
import { clsx } from "clsx";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Loader2,
  Replace,
  ReplaceAll,
  X,
  AlertTriangle,
  Lock,
} from "lucide-react";
import {
  formatSearchSummary,
  type SearchPane,
  type SearchQuery,
  type SearchResult,
  type SearchScope,
} from "@/lib/search";

export interface FindReplaceBarProps {
  query: SearchQuery;
  replacement: string;
  result: SearchResult | null;
  error: string | null;
  searching: boolean;
  activeIndex: number;
  showReplace: boolean;
  readOnly: boolean;
  /** Optional additional reason why replace is disabled (e.g. searching read-only merge inputs). */
  replaceDisabledReason?: string;
  allowedScopes: SearchScope[];
  /** Incremented by parent whenever Mod-F / Mod-H is pressed so the input re-focuses. */
  focusToken: number;
  focusReplaceToken?: number;
  onQueryChange: (patch: Partial<SearchQuery>, immediate?: boolean) => void;
  onReplacementChange: (value: string) => void;
  onToggleReplace: (show: boolean) => void;
  onNext: () => void;
  onPrev: () => void;
  onReplaceOne: () => void;
  onReplaceAll: (target: "left" | "right" | "output" | "both") => void;
  onClose: () => void;
}

const SCOPE_LABELS: Record<SearchScope, MessageKey> = {
  both: "text.pane.both",
  left: "text.pane.left",
  right: "text.pane.right",
  output: "text.pane.output",
};

function paneLabel(p: SearchPane): string {
  return t(SCOPE_LABELS[p]);
}

export function FindReplaceBar({
  query,
  replacement,
  result,
  error,
  searching,
  activeIndex,
  showReplace,
  readOnly,
  replaceDisabledReason,
  allowedScopes,
  focusToken,
  focusReplaceToken = 0,
  onQueryChange,
  onReplacementChange,
  onToggleReplace,
  onNext,
  onPrev,
  onReplaceOne,
  onReplaceAll,
  onClose,
}: FindReplaceBarProps) {
  const tr = useT();
  const findInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const [confirmReplaceAll, setConfirmReplaceAll] = useState(false);

  useEffect(() => {
    const el = findInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [focusToken]);

  useEffect(() => {
    if (focusReplaceToken > 0 && showReplace && !readOnly) {
      replaceInputRef.current?.focus();
    }
  }, [focusReplaceToken, showReplace, readOnly]);

  // Dismiss pending Replace All confirmation whenever query or result changes.
  useEffect(() => {
    setConfirmReplaceAll(false);
  }, [query.text, query.regex, query.caseSensitive, query.wholeWord, query.inSelection, query.scope, query.multiline, result?.matches.length]);

  const totalMatches = result?.matches.length ?? 0;
  const hasQuery = query.text.length > 0;
  const summary = formatSearchSummary(result);
  const effectiveReplaceDisabled = readOnly || Boolean(replaceDisabledReason);
  const disabledReason = readOnly
    ? tr("text.find.readOnly")
    : replaceDisabledReason;

  // Determine affected panes and counts for Replace All confirmation.
  const affectedPanes: Array<{ pane: SearchPane; count: number }> = [];
  if (result) {
    const candidates: SearchPane[] =
      query.scope === "both" ? ["left", "right"] : [query.scope];
    for (const p of candidates) {
      const c = result.counts[p] ?? 0;
      if (c > 0) affectedPanes.push({ pane: p, count: c });
    }
  }
  const replaceAllCount = affectedPanes.reduce((sum, item) => sum + item.count, 0);

  const handleFindKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (confirmReplaceAll) {
        setConfirmReplaceAll(false);
      } else {
        onClose();
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) onPrev();
      else onNext();
      return;
    }
    if (e.key === "F3") {
      e.preventDefault();
      if (e.shiftKey) onPrev();
      else onNext();
    }
  };

  const handleReplaceKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (confirmReplaceAll) {
        setConfirmReplaceAll(false);
      } else {
        onClose();
      }
      return;
    }
    if (e.key === "Enter" && !effectiveReplaceDisabled && totalMatches > 0) {
      e.preventDefault();
      onReplaceOne();
    }
  };

  return (
    <div
      role="region"
      aria-label={tr("text.find.region")}
      data-testid="find-replace-bar"
      className="shrink-0 border-b border-tc-border bg-tc-panel px-3 py-1.5 text-xs shadow-xs"
    >
      {/* Row 1: Find input + toggles + scope + match count + navigation */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => onToggleReplace(!showReplace)}
          aria-expanded={showReplace}
          aria-label={showReplace ? tr("text.find.hideReplace") : tr("text.find.showReplace")}
          title={
            showReplace
              ? tr("text.find.hideReplace")
              : tr("text.find.showReplaceShortcut", { shortcut: "Ctrl+H" })
          }
          data-testid="find-toggle-replace"
          className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
        >
          {showReplace ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>

        <div className="relative flex items-center">
          <input
            ref={findInputRef}
            type="text"
            role="searchbox"
            aria-label={tr("text.find.find")}
            aria-invalid={error ? "true" : undefined}
            data-testid="find-input"
            value={query.text}
            onChange={(e) => onQueryChange({ text: e.target.value })}
            onKeyDown={handleFindKeyDown}
            placeholder={tr("text.find.findPlaceholder")}
            spellCheck={false}
            className={clsx(
              "w-56 rounded border bg-tc-bg px-2 py-1 text-xs text-tc-text outline-none placeholder:text-tc-text-muted",
              error
                ? "border-tc-diff ring-1 ring-tc-diff"
                : "border-tc-border focus:border-tc-blue"
            )}
          />
          {searching && (
            <Loader2
              size={12}
              data-testid="find-searching-spinner"
              className="pointer-events-none absolute right-2 animate-spin text-tc-blue"
            />
          )}
        </div>

        {/* Query option toggles */}
        <div className="flex items-center gap-0.5" role="group" aria-label="Search options">
          <button
            type="button"
            aria-pressed={query.caseSensitive}
            title={tr("text.find.matchCase")}
            data-testid="find-toggle-case"
            onClick={() => onQueryChange({ caseSensitive: !query.caseSensitive }, true)}
            className={clsx(
              "rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium transition-colors",
              query.caseSensitive
                ? "border-tc-blue bg-tc-blue/15 text-tc-blue"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            Aa
          </button>
          <button
            type="button"
            aria-pressed={query.regex}
            title={tr("text.find.regex")}
            data-testid="find-toggle-regex"
            onClick={() => onQueryChange({ regex: !query.regex }, true)}
            className={clsx(
              "rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium transition-colors",
              query.regex
                ? "border-tc-blue bg-tc-blue/15 text-tc-blue"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            .*
          </button>
          <button
            type="button"
            aria-pressed={query.wholeWord}
            title={tr("text.find.wholeWord")}
            data-testid="find-toggle-word"
            onClick={() => onQueryChange({ wholeWord: !query.wholeWord }, true)}
            className={clsx(
              "rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium transition-colors",
              query.wholeWord
                ? "border-tc-blue bg-tc-blue/15 text-tc-blue"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            W
          </button>
          <button
            type="button"
            aria-pressed={query.multiline}
            title={tr("text.find.multiline")}
            data-testid="find-toggle-multiline"
            onClick={() => onQueryChange({ multiline: !query.multiline }, true)}
            className={clsx(
              "rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium transition-colors",
              query.multiline
                ? "border-tc-blue bg-tc-blue/15 text-tc-blue"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            \n
          </button>
          <button
            type="button"
            aria-pressed={query.inSelection}
            title={tr("text.find.inSelection")}
            data-testid="find-toggle-selection"
            onClick={() => onQueryChange({ inSelection: !query.inSelection }, true)}
            className={clsx(
              "rounded border px-1.5 py-0.5 text-[11px] font-medium transition-colors",
              query.inSelection
                ? "border-tc-blue bg-tc-blue/15 text-tc-blue"
                : "border-tc-border text-tc-text-muted hover:text-tc-text"
            )}
          >
            Sel
          </button>
        </div>

        {/* Pane scope selector */}
        <div
          className="flex items-center rounded border border-tc-border bg-tc-bg p-0.5"
          role="group"
          aria-label={tr("text.find.scope")}
        >
          {allowedScopes.map((scope) => (
            <button
              key={scope}
              type="button"
              aria-pressed={query.scope === scope}
              data-testid={`find-scope-${scope}`}
              onClick={() => onQueryChange({ scope }, true)}
              className={clsx(
                "rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
                query.scope === scope
                  ? "bg-tc-blue text-white"
                  : "text-tc-text-muted hover:text-tc-text"
              )}
            >
              {tr(SCOPE_LABELS[scope])}
            </button>
          ))}
        </div>

        {/* Active match index + per-pane summary */}
        <div
          aria-live="polite"
          data-testid="find-status"
          className="flex items-center gap-2 text-[11px] text-tc-text-muted"
        >
          {hasQuery && !error && (
            <>
              <span data-testid="find-index" className="font-mono font-semibold text-tc-text tabular-nums">
                {totalMatches > 0 ? `${activeIndex + 1}/${totalMatches}` : "0/0"}
              </span>
              <span data-testid="find-summary">{summary}</span>
              {result && query.scope === "both" && totalMatches > 0 && (
                <span data-testid="find-pane-counts" className="font-mono text-[10px]">
                  (L:{result.counts.left} R:{result.counts.right})
                </span>
              )}
              {result?.truncated && (
                <span
                  data-testid="find-truncated-warning"
                  className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                >
                  <AlertTriangle size={11} /> {tr("text.find.resultsCapped")}
                </span>
              )}
            </>
          )}
        </div>

        {/* Prev / Next / Close */}
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            onClick={onPrev}
            disabled={totalMatches === 0}
            title={tr("text.find.previousTitle", { shortcut: "Shift+Enter / Shift+F3" })}
            aria-label={tr("text.find.previous")}
            data-testid="find-prev"
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={totalMatches === 0}
            title={tr("text.find.nextTitle", { shortcut: "Enter / F3" })}
            aria-label={tr("text.find.next")}
            data-testid="find-next"
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={tr("text.find.closeTitle", { shortcut: "Escape" })}
            aria-label={tr("text.find.close")}
            data-testid="find-close"
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Validation / timeout error message */}
      {error && (
        <div
          role="alert"
          data-testid="find-error"
          className="mt-1 flex items-center gap-1.5 pl-6 text-[11px] font-medium text-tc-diff"
        >
          <AlertTriangle size={12} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Row 2: Replace controls */}
      {showReplace && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-6">
          <input
            ref={replaceInputRef}
            type="text"
            aria-label={tr("text.find.replace")}
            data-testid="replace-input"
            value={replacement}
            disabled={effectiveReplaceDisabled}
            onChange={(e) => onReplacementChange(e.target.value)}
            onKeyDown={handleReplaceKeyDown}
            placeholder={query.regex ? tr("text.find.replaceRegexPlaceholder") : tr("text.find.replacePlaceholder")}
            spellCheck={false}
            className={clsx(
              "w-56 rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text outline-none placeholder:text-tc-text-muted focus:border-tc-blue",
              effectiveReplaceDisabled && "cursor-not-allowed opacity-50"
            )}
          />
          <button
            type="button"
            onClick={onReplaceOne}
            disabled={effectiveReplaceDisabled || totalMatches === 0 || Boolean(error)}
            title={disabledReason ?? tr("text.find.replaceOneTitle")}
            data-testid="replace-one-btn"
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-1 text-[11px] font-medium text-tc-text hover:border-tc-blue disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Replace size={12} /> {tr("text.find.replace")}
          </button>
          <button
            type="button"
            onClick={() => {
              if (replaceAllCount > 0) setConfirmReplaceAll(true);
            }}
            disabled={effectiveReplaceDisabled || replaceAllCount === 0 || Boolean(error)}
            title={disabledReason ?? tr("text.find.replaceAllTitle")}
            data-testid="replace-all-btn"
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-1 text-[11px] font-medium text-tc-text hover:border-tc-blue disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ReplaceAll size={12} /> {tr("text.find.replaceAll")}
          </button>

          {effectiveReplaceDisabled && disabledReason && (
            <span
              data-testid="replace-disabled-reason"
              className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300"
            >
              <Lock size={11} /> {disabledReason}
            </span>
          )}
        </div>
      )}

      {/* Inline Replace All confirmation with exact count and affected panes */}
      {showReplace && confirmReplaceAll && !effectiveReplaceDisabled && replaceAllCount > 0 && (
        <div
          role="alertdialog"
          aria-label={tr("text.find.confirmLabel")}
          data-testid="replace-all-confirm"
          className="mt-1.5 ml-6 flex flex-wrap items-center gap-2 rounded border border-amber-400/60 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-amber-600/50 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <span>
            <FormattedMessage
              id="text.find.confirmText"
              values={{
                count: replaceAllCount,
                panes: formatList(
                  affectedPanes.map((a) => tr("text.find.paneCount", { pane: paneLabel(a.pane), count: a.count }))
                ),
              }}
              components={{ strong: (chunk) => <strong>{chunk}</strong> }}
            />
          </span>
          <button
            type="button"
            data-testid="replace-all-confirm-yes"
            onClick={() => {
              setConfirmReplaceAll(false);
              onReplaceAll(query.scope);
            }}
            className="btn-primary rounded px-2 py-0.5 text-[11px] font-semibold text-white"
          >
            {tr("text.find.confirm")}
          </button>
          <button
            type="button"
            data-testid="replace-all-confirm-cancel"
            onClick={() => setConfirmReplaceAll(false)}
            className="rounded border border-tc-border bg-tc-panel px-2 py-0.5 text-[11px] text-tc-text hover:bg-tc-bg"
          >
            {tr("text.find.cancel")}
          </button>
        </div>
      )}
    </div>
  );
}
