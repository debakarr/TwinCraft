import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  FileText,
  FolderTree,
  GitMerge,
  Settings,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  buildSessionFromRequest,
  expectedKindForMode,
  formatCompareMessage,
  getRecentPaths,
  inputRefDisplayName,
  inputRefToPath,
  pathToInputRef,
  slotsForMode,
  suggestCounterpartPath,
  swapRequestBaseWithLeft,
  swapRequestSides,
  switchCompareMode,
  validateCompareRequest,
  validateCompareRequestSync,
  type CompareMode,
  type CompareRequest,
  type CompareSlot,
  type CompareValidationResult,
  type OpenTarget,
} from "@/lib/compare";
import { isDeadKey, isStoredKey } from "@/lib/fileStore";
import { getFormat } from "@/lib/formats";
import { deriveSessionName } from "@/lib/sessions";
import { SUPPORTED_ENCODINGS } from "@/lib/text";
import { getView, ViewResolutionError } from "@/lib/views";
import { useAppStore } from "@/stores/appStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { SlotInputRow } from "./SlotInputRow";

const VALIDATION_DEBOUNCE_MS = 180;

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    "a[href]",
    "button:not([disabled])",
    'input:not([disabled]):not([type="hidden"])',
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.offsetParent !== null || el.getBoundingClientRect().width > 0
  );
}

function prefersReducedMotion(settingValue: unknown): boolean {
  if (settingValue === "on") return true;
  if (settingValue === "off") return false;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

export interface CompareDialogProps {
  /** `"modal"` (default) renders the global overlay dialog; `"inline"` embeds directly on Home. */
  variant?: "modal" | "inline";
  /** Controlled mode for inline Home integration. */
  mode?: CompareMode;
  onModeChange?: (mode: CompareMode) => void;
  /** Optional heading override for inline mode (e.g. "Folder Compare", "Text Compare", "Text Merge"). */
  inlineTitle?: string;
  /** Optional extra action buttons rendered in the inline footer (e.g. Compare with Clipboard). */
  extraActions?: React.ReactNode;
  /** Optional callback to mirror raw slot strings to parent (used by Home's clipboard compare). */
  onSlotValuesChange?: (slots: Partial<Record<CompareSlot, string>>) => void;
}

const MODE_TABS: readonly { mode: CompareMode; label: string; icon: typeof FileText }[] = [
  { mode: "files", label: "Files", icon: FileText },
  { mode: "folders", label: "Folders", icon: FolderTree },
  { mode: "merge", label: "Merge", icon: GitMerge },
];

export function CompareDialog({
  variant = "modal",
  mode: controlledMode,
  onModeChange,
  inlineTitle,
  extraActions,
  onSlotValuesChange,
}: CompareDialogProps) {
  const isModal = variant === "modal";

  const compareOpen = useLauncherStore((s) => s.compareOpen);
  const comparePrefill = useLauncherStore((s) => s.comparePrefill);
  const compareToken = useLauncherStore((s) => s.compareToken);
  const closeCompareDialog = useLauncherStore((s) => s.closeCompareDialog);
  const lastMode = useLauncherStore((s) => s.lastMode);
  const lastRules = useLauncherStore((s) => s.lastRules);
  const lastOpenIn = useLauncherStore((s) => s.lastOpenIn);
  const setLastLauncherPrefs = useLauncherStore((s) => s.setLastLauncherPrefs);
  const recentPaths = useLauncherStore((s) => s.recentPaths);
  const recordRecentPath = useLauncherStore((s) => s.recordRecentPath);
  const clearRecentPaths = useLauncherStore((s) => s.clearRecentPaths);
  const openFileInfo = useLauncherStore((s) => s.openFileInfo);

  const openTab = useAppStore((s) => s.openTab);
  const openSession = useAppStore((s) => s.openSession);
  const createSessionRecord = useAppStore((s) => s.createSessionRecord);
  const reducedMotionSetting = useSettingsStore((s) => s.get("appearance.reducedMotion"));

  const [request, setRequest] = useState<CompareRequest>(() => ({
    mode: controlledMode ?? lastMode,
    left: null,
    right: null,
    base: null,
    rules: lastRules,
    openIn: lastOpenIn,
  }));
  const [touchedSlots, setTouchedSlots] = useState<Partial<Record<CompareSlot, boolean>>>({});
  const [submittedOnce, setSubmittedOnce] = useState(false);
  const [modeNote, setModeNote] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  const [swapAnimating, setSwapAnimating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [suggestion, setSuggestion] = useState<{
    slot: CompareSlot;
    path: string;
    displayName: string;
    reason: string;
  } | null>(null);

  const syncValidation = useMemo(() => validateCompareRequestSync(request), [request]);
  const [asyncValidation, setAsyncValidation] = useState<CompareValidationResult | null>(null);
  const validatedRequestRef = useRef<CompareRequest | null>(null);
  const [validationSeq, setValidationSeq] = useState(0);
  const immediateNextRef = useRef(true);
  const dialogRef = useRef<HTMLDivElement>(null);
  const leftInputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const visible = isModal ? compareOpen : true;

  // Sync controlled mode from Home's three tiles when in inline variant.
  useEffect(() => {
    if (isModal || !controlledMode) return;
    setRequest((prev) => {
      if (prev.mode === controlledMode) return prev;
      const kinds: Partial<Record<CompareSlot, "file" | "folder" | "unknown">> = {
        left: asyncValidation?.slots.left?.kind,
        right: asyncValidation?.slots.right?.kind,
        base: asyncValidation?.slots.base?.kind,
      };
      const switched = switchCompareMode(prev, controlledMode, kinds);
      setModeNote(switched.note);
      setSubmitError(null);
      setSubmittedOnce(false);
      immediateNextRef.current = true;
      return switched.request;
    });
  }, [controlledMode, isModal]);

  // Reset modal draft from prefill whenever opened.
  useEffect(() => {
    if (!isModal || !compareOpen) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const pre = comparePrefill;
    const initialMode = pre?.mode ?? lastMode;
    setRequest({
      mode: initialMode,
      left: pre?.left ?? null,
      right: pre?.right ?? null,
      base: pre?.base ?? null,
      formatId: pre?.formatId,
      viewOverride: pre?.viewOverride,
      encoding: pre?.encoding,
      rules: pre?.rules ?? lastRules,
      openIn: pre?.openIn ?? lastOpenIn,
      overrideUnsupportedAsText: pre?.overrideUnsupportedAsText,
    });
    setTouchedSlots({
      left: Boolean(pre?.left),
      right: Boolean(pre?.right),
      base: Boolean(pre?.base),
    });
    setSubmittedOnce(false);
    setModeNote(null);
    setSubmitError(null);
    setShowMoreOptions(false);
    setSplitMenuOpen(false);
    setAsyncValidation(null);
    immediateNextRef.current = true;
    setValidationSeq((n) => n + 1);

    requestAnimationFrame(() => {
      leftInputRef.current?.focus();
    });
  }, [isModal, compareOpen, compareToken]);

  // Restore focus when modal closes.
  useEffect(() => {
    if (!isModal) return;
    if (!compareOpen && previousFocusRef.current) {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
    }
  }, [isModal, compareOpen]);

  // Mirror raw paths back to Home when inline (for Clipboard compare).
  useEffect(() => {
    if (!onSlotValuesChange) return;
    onSlotValuesChange({
      left: inputRefToPath(request.left),
      right: inputRefToPath(request.right),
      base: inputRefToPath(request.base),
    });
  }, [request.left, request.right, request.base, onSlotValuesChange]);

  // Debounced async FS validation (immediate on browse/pick/swap/prefill, 180ms on typing).
  useEffect(() => {
    if (!visible) return;
    const hasAny = Boolean(request.left || request.right || request.base);
    if (!hasAny) {
      validatedRequestRef.current = null;
      setAsyncValidation(null);
      return;
    }

    const controller = new AbortController();
    const delay = immediateNextRef.current ? 0 : VALIDATION_DEBOUNCE_MS;
    immediateNextRef.current = false;

    const run = () => {
      void validateCompareRequest(request, { signal: controller.signal }).then((res) => {
        if (!controller.signal.aborted) {
          validatedRequestRef.current = request;
          setAsyncValidation(res);
        }
      });
    };

    if (delay === 0) {
      run();
      return () => controller.abort();
    }

    const timer = setTimeout(run, delay);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, visible, validationSeq]);

  // Counterpart suggestion when exactly one of left/right is populated.
  useEffect(() => {
    if (!visible) return;
    const leftRaw = inputRefToPath(request.left).trim();
    const rightRaw = inputRefToPath(request.right).trim();
    if ((leftRaw && rightRaw) || (!leftRaw && !rightRaw)) {
      setSuggestion(null);
      return;
    }
    const sourcePath = leftRaw || rightRaw;
    const targetSlot: CompareSlot = leftRaw ? "right" : "left";
    const targetRecent = getRecentPaths(recentPaths, request.mode, targetSlot).map((e) => e.path);
    const controller = new AbortController();
    void suggestCounterpartPath(sourcePath, {
      expectedKind: expectedKindForMode(request.mode),
      recentPaths: targetRecent,
      signal: controller.signal,
    }).then((found) => {
      if (!controller.signal.aborted) {
        setSuggestion(found ? { slot: targetSlot, ...found } : null);
      }
    });
    return () => controller.abort();
  }, [request.left, request.right, request.mode, recentPaths, visible]);

  const effectiveValidation = asyncValidation ?? syncValidation;

  const handleModeSelect = useCallback(
    (nextMode: CompareMode) => {
      const kinds: Partial<Record<CompareSlot, "file" | "folder" | "unknown">> = {
        left: effectiveValidation.slots.left?.kind,
        right: effectiveValidation.slots.right?.kind,
        base: effectiveValidation.slots.base?.kind,
      };
      const switched = switchCompareMode(request, nextMode, kinds);
      setRequest(switched.request);
      setModeNote(switched.note);
      setSubmitError(null);
      setSubmittedOnce(false);
      setAsyncValidation(null);
      immediateNextRef.current = true;
      onModeChange?.(nextMode);
    },
    [effectiveValidation.slots, onModeChange, request]
  );

  const handleSlotChange = useCallback(
    (slot: CompareSlot, nextPath: string, opts?: { immediate?: boolean; displayName?: string }) => {
      setSubmitError(null);
      setModeNote(null);
      setTouchedSlots((prev) => ({ ...prev, [slot]: true }));
      immediateNextRef.current = Boolean(opts?.immediate);
      const ref = pathToInputRef(nextPath, opts?.displayName);
      setRequest((prev) => ({
        ...prev,
        [slot]: ref,
        overrideUnsupportedAsText: false,
      }));
    },
    []
  );

  const handleSwapSides = useCallback(() => {
    setRequest((prev) => swapRequestSides(prev));
    setSubmitError(null);
    immediateNextRef.current = true;
    if (!prefersReducedMotion(reducedMotionSetting)) {
      setSwapAnimating(true);
      setTimeout(() => setSwapAnimating(false), 180);
    }
  }, [reducedMotionSetting]);

  const handleSwapBaseWithLeft = useCallback(() => {
    setRequest((prev) => swapRequestBaseWithLeft(prev));
    setSubmitError(null);
    immediateNextRef.current = true;
  }, []);

  const handleSubmit = useCallback(
    async (openTarget?: OpenTarget) => {
      if (submitting) return;
      setSubmittedOnce(true);
      setSubmitError(null);
      setSplitMenuOpen(false);
      setSubmitting(true);

      try {
        // Reuse fresh in-memory validation synchronously when possible to avoid a
        // redundant async tick (and keep Home->View transitions instant); always
        // re-validate desktop/external or unvalidated requests right before open.
        const activePaths = slotsForMode(request.mode).map((slot) => {
          const ref = slot === "left" ? request.left : slot === "right" ? request.right : request.base;
          return inputRefToPath(ref).trim();
        });
        const allManagedLive =
          activePaths.length > 0 &&
          activePaths.every((p) => isStoredKey(p) && !p.startsWith("desktop://") && !isDeadKey(p));
        const fresh =
          asyncValidation &&
          validatedRequestRef.current === request &&
          asyncValidation.valid &&
          allManagedLive
            ? asyncValidation
            : await validateCompareRequest(request);
        validatedRequestRef.current = request;
        setAsyncValidation(fresh);

        if (!fresh.valid) {
          setSubmitError(formatCompareMessage("compare.error.changedBeforeOpen"));
          return;
        }

        const effectiveTarget = openTarget ?? request.openIn ?? "tab";
        const descriptor = buildSessionFromRequest(
          { ...request, openIn: effectiveTarget },
          fresh
        );

        // Record recent paths per slot (path + displayName only, never contents/handles).
        for (const slot of slotsForMode(request.mode)) {
          const det = fresh.slots[slot];
          const ref = slot === "left" ? request.left : slot === "right" ? request.right : request.base;
          const raw = det?.path ?? inputRefToPath(ref);
          if (raw) {
            recordRecentPath(request.mode, slot, {
              path: raw,
              displayName: det?.displayName ?? inputRefDisplayName(ref),
              kind: det?.kind === "folder" ? "folder" : "file",
            });
          }
        }

        setLastLauncherPrefs({
          lastMode: request.mode,
          lastRules: request.rules ?? {},
          lastOpenIn: effectiveTarget,
        });

        const name = deriveSessionName(descriptor);
        const record = createSessionRecord(descriptor, { name });

        if (effectiveTarget === "current") {
          openSession(descriptor);
        } else {
          openTab(descriptor, { sessionId: record.id, title: record.name });
        }

        if (isModal) {
          closeCompareDialog();
        }
      } catch (err) {
        if (err instanceof ViewResolutionError) {
          setSubmitError(err.message);
        } else {
          setSubmitError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      asyncValidation,
      closeCompareDialog,
      createSessionRecord,
      isModal,
      openSession,
      openTab,
      recordRecentPath,
      request,
      setLastLauncherPrefs,
      submitting,
    ]
  );

  // Modal keyboard trap, Escape close, and Alt+S swap.
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "s") {
        // In inline mode, only handle Alt+S when focus is inside the inline launcher or body (no modal open).
        if (!isModal && document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        handleSwapSides();
        return;
      }

      if (!isModal) return;

      if (e.key === "Escape") {
        e.preventDefault();
        closeCompareDialog();
        return;
      }

      if (e.key === "Tab" && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, isModal, closeCompareDialog, handleSwapSides]);

  if (!visible) return null;

  const activeSlots = slotsForMode(request.mode);
  const expectedKind = expectedKindForMode(request.mode);
  const testIdPrefix = isModal ? "compare-dialog" : "home-compare";

  // Disable Compare when synchronous validation blocks OR completed async validation blocks.
  const canCompare =
    syncValidation.valid &&
    (asyncValidation === null || asyncValidation.valid) &&
    !submitting;

  const blockingSummary =
    effectiveValidation.blockingIssues.length > 0
      ? formatCompareMessage(
          effectiveValidation.blockingIssues[0].messageKey,
          effectiveValidation.blockingIssues[0].values
        )
      : null;

  const visibleIssuesForSlot = (slot: CompareSlot) => {
    const all = effectiveValidation.issues.filter((i) => i.slot === slot);
    if (submittedOnce || touchedSlots[slot]) return all;
    // Before a slot is touched/submitted, don't flash "required" red errors on blank inputs;
    // still show non-required warnings/errors (like same-path or prefilled invalid path).
    return all.filter((i) => i.code !== "required" && i.code !== "merge-needs-base");
  };

  const resolvedFormatObj = request.formatId
    ? getFormat(request.formatId)
    : effectiveValidation.resolvedFormat;
  const resolvedViewDef = effectiveValidation.resolvedView
    ? getView(effectiveValidation.resolvedView, { includeDisabled: true })
    : undefined;

  const ignoreWhitespace = request.rules?.whitespace === "ignore-all";
  const ignoreCase = request.rules?.case === "insensitive";

  const formBody = (
    <div className="flex flex-col gap-4">
      {/* Mode tabs (modal) or heading (inline) */}
      {isModal ? (
        <div
          role="tablist"
          aria-label="Comparison mode"
          className="inline-flex rounded-lg border border-dv-border bg-dv-bg p-0.5"
        >
          {MODE_TABS.map(({ mode: m, label, icon: Icon }) => {
            const active = request.mode === m;
            return (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`compare-dialog-mode-${m}`}
                onClick={() => handleModeSelect(m)}
                className={clsx(
                  "flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-dv-panel text-dv-text shadow-sm ring-1 ring-dv-border"
                    : "text-dv-text-muted hover:text-dv-text"
                )}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-dv-text">
            {inlineTitle ??
              (request.mode === "folders"
                ? "Folder Compare"
                : request.mode === "merge"
                  ? "Text Merge"
                  : "Text Compare")}
          </h3>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="home-compare-swap-btn"
              onClick={handleSwapSides}
              disabled={!request.left && !request.right}
              title="Swap Left and Right (Alt+S)"
              aria-label="Swap Left and Right"
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-dv-border px-2 py-1 text-xs text-dv-text-muted hover:text-dv-text disabled:opacity-40"
            >
              <ArrowLeftRight
                size={13}
                className={clsx(swapAnimating && "transition-transform duration-150 rotate-180")}
              />
              <span>Swap</span>
            </button>
            <button
              type="button"
              data-testid="home-compare-more-dialog-btn"
              onClick={() =>
                useLauncherStore.getState().openCompareDialog({
                  ...request,
                })
              }
              title="Open full Compare dialog (Cmd/Ctrl+N)"
              className="toolbar-btn inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-dv-blue hover:underline"
            >
              More options
            </button>
          </div>
        </div>
      )}

      {modeNote && (
        <div
          role="status"
          data-testid={`${testIdPrefix}-mode-note`}
          className="rounded-md border border-dv-border bg-dv-bg px-3 py-1.5 text-xs text-dv-text-muted"
        >
          {modeNote}
        </div>
      )}

      {/* Input rows */}
      <div className="flex flex-col gap-3">
        {activeSlots.map((slot) => {
          const ref = slot === "left" ? request.left : slot === "right" ? request.right : request.base;
          const slotLabel = slot === "left" ? "Left" : slot === "right" ? "Right" : "Base";
          const rawVal = inputRefToPath(ref);
          return (
            <SlotInputRow
              key={slot}
              slot={slot}
              label={slotLabel}
              required
              expectedKind={expectedKind}
              value={rawVal}
              onChange={(nextPath, opts) => handleSlotChange(slot, nextPath, opts)}
              detection={effectiveValidation.slots[slot]}
              issues={visibleIssuesForSlot(slot)}
              recentEntries={getRecentPaths(recentPaths, request.mode, slot)}
              onClearRecent={() => clearRecentPaths(request.mode, slot)}
              onInspect={
                rawVal.trim()
                  ? () => {
                      const otherRef = slot === "left" ? request.right : request.left;
                      if (slot === "left" && otherRef) {
                        openFileInfo(ref ?? rawVal, otherRef);
                      } else if (slot === "right" && otherRef) {
                        openFileInfo(otherRef, ref ?? rawVal);
                      } else {
                        openFileInfo(ref ?? rawVal);
                      }
                    }
                  : undefined
              }
              selectedFormatId={request.formatId}
              onOverrideFormat={
                expectedKind === "file"
                  ? (fmtId) => {
                      immediateNextRef.current = true;
                      setRequest((prev) => ({
                        ...prev,
                        formatId: fmtId,
                        overrideUnsupportedAsText: false,
                      }));
                    }
                  : undefined
              }
              onCompareFoldersInstead={
                expectedKind === "file" ? () => handleModeSelect("folders") : undefined
              }
              onOverrideUnsupportedAsText={() => {
                immediateNextRef.current = true;
                setRequest((prev) => ({
                  ...prev,
                  overrideUnsupportedAsText: true,
                }));
              }}
              suggestion={suggestion?.slot === slot ? suggestion : null}
              onAcceptSuggestion={(p, dn) =>
                handleSlotChange(slot, p, { immediate: true, displayName: dn })
              }
              inputRef={slot === "left" ? leftInputRef : undefined}
              onEnterSubmit={(mod) => void handleSubmit(mod ? "tab" : undefined)}
              testIdPrefix={testIdPrefix}
            />
          );
        })}

        {/* Swap controls (modal) */}
        {isModal && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="compare-dialog-swap-btn"
              onClick={handleSwapSides}
              disabled={!request.left && !request.right}
              title="Swap Left and Right (Alt+S)"
              className="toolbar-btn inline-flex items-center gap-1.5 rounded-md border border-dv-border px-2.5 py-1 text-xs font-medium text-dv-text hover:border-dv-blue disabled:opacity-40"
            >
              <ArrowLeftRight
                size={13}
                className={clsx(swapAnimating && "transition-transform duration-150 rotate-180")}
              />
              <span>Swap Left / Right</span>
              <kbd className="rounded border border-dv-border bg-dv-bg px-1 text-[10px] text-dv-text-muted">
                Alt+S
              </kbd>
            </button>

            {request.mode === "merge" && (
              <button
                type="button"
                data-testid="compare-dialog-swap-base-btn"
                onClick={handleSwapBaseWithLeft}
                disabled={!request.left && !request.base}
                className="toolbar-btn inline-flex items-center gap-1.5 rounded-md border border-dv-border px-2.5 py-1 text-xs text-dv-text-muted hover:text-dv-text disabled:opacity-40"
              >
                <ArrowLeftRight size={13} />
                <span>Swap Base / Left</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Options summary chips + expandable More options */}
      {request.mode !== "folders" && (
        <div className="flex flex-col gap-2 rounded-lg border border-dv-border/70 bg-dv-bg/60 px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span
                data-testid={`${testIdPrefix}-chip-view`}
                className="rounded-full border border-dv-border bg-dv-panel px-2 py-0.5 font-medium text-dv-text"
              >
                View: {resolvedViewDef?.label ?? "Auto"}
              </span>
              {resolvedFormatObj && (
                <span
                  data-testid={`${testIdPrefix}-chip-format`}
                  className="rounded-full border border-dv-border bg-dv-panel px-2 py-0.5 text-dv-text-muted"
                >
                  {resolvedFormatObj.label}
                </span>
              )}
              {ignoreWhitespace && (
                <span className="rounded-full border border-dv-blue/40 bg-dv-blue/10 px-2 py-0.5 text-dv-blue">
                  Ignore whitespace
                </span>
              )}
              {ignoreCase && (
                <span className="rounded-full border border-dv-blue/40 bg-dv-blue/10 px-2 py-0.5 text-dv-blue">
                  Ignore case
                </span>
              )}
              {request.encoding && (
                <span className="rounded-full border border-dv-blue/40 bg-dv-blue/10 px-2 py-0.5 text-dv-blue">
                  {request.encoding.toUpperCase()}
                </span>
              )}
            </div>
            <button
              type="button"
              data-testid={`${testIdPrefix}-toggle-options`}
              onClick={() => setShowMoreOptions((o) => !o)}
              aria-expanded={showMoreOptions}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-dv-blue hover:underline"
            >
              <SlidersHorizontal size={12} />
              <span>{showMoreOptions ? "Hide options" : "Options"}</span>
            </button>
          </div>

          {showMoreOptions && (
            <div
              data-testid={`${testIdPrefix}-options-panel`}
              className="mt-1 flex flex-wrap items-center gap-3 border-t border-dv-border/60 pt-2 text-xs"
            >
              <label className="inline-flex items-center gap-1.5 text-dv-text">
                <input
                  type="checkbox"
                  checked={ignoreWhitespace}
                  onChange={(e) =>
                    setRequest((prev) => ({
                      ...prev,
                      rules: {
                        ...prev.rules,
                        whitespace: e.target.checked ? "ignore-all" : "exact",
                      },
                    }))
                  }
                />
                <span>Ignore whitespace</span>
              </label>

              <label className="inline-flex items-center gap-1.5 text-dv-text">
                <input
                  type="checkbox"
                  checked={ignoreCase}
                  onChange={(e) =>
                    setRequest((prev) => ({
                      ...prev,
                      rules: {
                        ...prev.rules,
                        case: e.target.checked ? "insensitive" : "sensitive",
                      },
                    }))
                  }
                />
                <span>Ignore case</span>
              </label>

              <label className="inline-flex items-center gap-1.5 text-dv-text-muted">
                <span>Encoding:</span>
                <select
                  aria-label="Encoding override"
                  value={request.encoding ?? ""}
                  onChange={(e) =>
                    setRequest((prev) => ({
                      ...prev,
                      encoding: e.target.value || undefined,
                    }))
                  }
                  className="rounded border border-dv-border bg-dv-panel px-1.5 py-0.5 text-xs text-dv-text"
                >
                  <option value="">Auto-detect</option>
                  {SUPPORTED_ENCODINGS.map((enc) => (
                    <option key={enc.id} value={enc.id}>
                      {enc.label}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                onClick={() =>
                  useSettingsStore.getState().openSettings({ section: "file-views", scope: "global" })
                }
                className="ml-auto inline-flex items-center gap-1 text-[11px] text-dv-blue hover:underline"
              >
                <Settings size={11} /> Settings…
              </button>
            </div>
          )}
        </div>
      )}

      {submitError && (
        <p
          role="alert"
          data-testid={`${testIdPrefix}-submit-error`}
          className="rounded-md border border-dv-diff/40 bg-dv-diff/10 px-3 py-2 text-xs text-dv-diff"
        >
          {submitError}
        </p>
      )}
    </div>
  );

  const footerContent = (
    <div className="flex flex-col gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 flex-1 text-[11px] text-dv-text-muted">
        {!canCompare && blockingSummary ? (
          <span data-testid={`${testIdPrefix}-disabled-reason`} className="truncate">
            {blockingSummary}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {isModal && (
          <button
            type="button"
            data-testid="compare-dialog-cancel-btn"
            onClick={closeCompareDialog}
            className="toolbar-btn rounded-lg border border-dv-border px-3 py-1.5 text-sm font-medium text-dv-text"
          >
            Cancel
          </button>
        )}

        <div className="relative inline-flex">
          <button
            type="button"
            data-testid={`${testIdPrefix}-submit-btn`}
            onClick={() => void handleSubmit()}
            disabled={!canCompare}
            className="btn-primary inline-flex items-center justify-center gap-1.5 rounded-l-lg px-4 py-1.5 text-sm font-semibold text-white"
          >
            Compare <ArrowRight size={15} />
          </button>
          <button
            type="button"
            data-testid={`${testIdPrefix}-split-btn`}
            disabled={!canCompare}
            aria-label="More open options"
            aria-expanded={splitMenuOpen}
            onClick={() => setSplitMenuOpen((o) => !o)}
            className="btn-primary inline-flex items-center rounded-r-lg border-l border-white/25 px-2 py-1.5 text-white"
          >
            <ChevronDown size={14} />
          </button>

          {splitMenuOpen && (
            <div
              role="menu"
              data-testid={`${testIdPrefix}-split-menu`}
              className="absolute bottom-full right-0 z-30 mb-1 w-48 rounded-lg border border-dv-border bg-dv-panel py-1 shadow-xl"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleSubmit("tab")}
                className="w-full px-3 py-1.5 text-left text-xs text-dv-text hover:bg-dv-bg"
              >
                Compare in new tab
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleSubmit("current")}
                className="w-full px-3 py-1.5 text-left text-xs text-dv-text hover:bg-dv-bg"
              >
                Compare in current tab
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleSubmit("window")}
                className="w-full px-3 py-1.5 text-left text-xs text-dv-text hover:bg-dv-bg"
              >
                Compare in new window
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
    {extraActions && (
      <div className="flex flex-wrap items-center gap-2 border-t border-dv-border/70 pt-3">{extraActions}</div>
    )}
    </div>
  );

  if (!isModal) {
    return (
      <div
        data-testid="home-compare-inline"
        className="mt-5 rounded-xl border border-dv-border bg-dv-panel/60 p-5"
      >
        {formBody}
        <div className="mt-4">{footerContent}</div>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeCompareDialog();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="compare-dialog-title"
        data-testid="compare-dialog"
        className="flex h-full w-full flex-col bg-dv-panel text-dv-text shadow-2xl sm:h-auto sm:max-h-[90vh] sm:max-w-2xl sm:rounded-xl sm:border sm:border-dv-border"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-dv-border px-5 py-3.5">
          <div>
            <h2 id="compare-dialog-title" className="text-base font-semibold">
              New Comparison
            </h2>
            <p className="text-xs text-dv-text-muted">
              Choose files, folders, or a three-way merge. Enter compares; Mod+Enter opens in a new tab.
            </p>
          </div>
          <button
            type="button"
            onClick={closeCompareDialog}
            aria-label="Close Compare dialog"
            className="toolbar-btn rounded-md p-1.5 text-dv-text-muted hover:text-dv-text"
          >
            <X size={16} />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{formBody}</div>

        {/* Sticky footer */}
        <div className="shrink-0 border-t border-dv-border bg-dv-panel/95 px-5 py-3">
          {footerContent}
        </div>
      </div>
    </div>
  );
}
