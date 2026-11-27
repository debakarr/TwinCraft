import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  ArrowLeftRight,
  Binary,
  CheckCircle2,
  Eye,
  FileDiff,
  FileText,
  FolderOpen,
  Play,
  RotateCcw,
  ShieldAlert,
  SkipForward,
  X,
} from "lucide-react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useReportSource } from "@/components/report";
import { useSessionFeedback } from "@/components/feedback";
import { PatchHunkView, renderInlineSegments } from "@/components/patch/PatchHunkView";
import { PatchConfirmDialog, PatchRejectsModal } from "@/components/patch/PatchModals";
import { diffText, pickFolder, readFileText, saveTextToFile } from "@/lib/api";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import {
  commitPatchPlan,
  DEFAULT_APPLY_OPTIONS,
  defaultStrip,
  formatHunk,
  MAX_STRIP,
  parsePatch,
  PatchApplyError,
  patchStats,
  planPatchApply,
  resolvePatchPath,
  type PatchApplyPlan,
  type PatchCommitSummary,
  type PatchFile,
  type PatchFilePlan,
  type PatchHunk,
  type PatchSet,
  type RejectFile,
} from "@/lib/patch";
import { LOCKED_TOOLTIP, SessionLockedError } from "@/lib/sessions";
import { createSession, makeSessionInput, type ViewProps } from "@/lib/views";
import { activeSessionOf, useAppStore } from "@/stores/appStore";

type MainMode = "patch" | "preview";
type PreviewFormat = "side-by-side" | "unified";

function fileDisplayPath(file: PatchFile, strip: number): { label: string; error?: string } {
  const raw = file.newPath ?? file.oldPath;
  if (!raw) return { label: "(unnamed)" };
  const res = resolvePatchPath(raw, strip);
  if (res.ok) return { label: res.path };
  return { label: raw, error: res.reason };
}

function fileChangeCounts(file: PatchFile): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.kind === "add") added++;
      else if (l.kind === "remove") removed++;
    }
  }
  return { added, removed };
}

function FileStatusPill({ plan }: { plan?: PatchFilePlan }) {
  if (!plan) return null;
  switch (plan.status) {
    case "clean":
      return (
        <span className="rounded bg-bc-equal/15 px-1.5 py-px text-[10px] font-medium text-bc-equal">
          Clean
        </span>
      );
    case "offset":
      return (
        <span className="rounded bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700 dark:text-amber-300">
          Offset
        </span>
      );
    case "partial":
      return (
        <span className="rounded bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700 dark:text-amber-300">
          Partial
        </span>
      );
    case "rejected":
      return (
        <span className="rounded bg-bc-diff/15 px-1.5 py-px text-[10px] font-medium text-bc-diff">
          Rejected
        </span>
      );
    case "already-applied":
      return (
        <span className="rounded bg-bc-blue/15 px-1.5 py-px text-[10px] font-medium text-bc-blue">
          Already applied
        </span>
      );
    case "binary":
      return (
        <span className="rounded bg-bc-border px-1.5 py-px text-[10px] font-medium text-bc-text-muted">
          Binary
        </span>
      );
    case "rename-not-applied":
      return (
        <span className="rounded bg-bc-border px-1.5 py-px text-[10px] font-medium text-bc-text-muted">
          Rename skipped
        </span>
      );
    case "security-error":
      return (
        <span className="rounded bg-bc-diff/20 px-1.5 py-px text-[10px] font-semibold text-bc-diff">
          Blocked
        </span>
      );
    case "error":
      return (
        <span className="rounded bg-bc-diff/15 px-1.5 py-px text-[10px] font-medium text-bc-diff">
          Error
        </span>
      );
  }
}

function findOverlappingDirtyTabs(plan: PatchApplyPlan): string[] {
  const tabs = useAppStore.getState().tabs;
  const targetPaths = new Set<string>();
  const targetBasenames = new Set<string>();
  for (const fp of plan.files) {
    if (!fp.willMutate) continue;
    if (fp.targetFsPath) targetPaths.add(fp.targetFsPath);
    if (fp.oldFsPath) targetPaths.add(fp.oldFsPath);
    if (fp.resolvedPath) {
      const base = fp.resolvedPath.split("/").pop();
      if (base) targetBasenames.add(base);
    }
  }
  if (targetPaths.size === 0) return [];

  const affected: string[] = [];
  for (const tab of tabs) {
    if (!tab.dirty || !tab.navigation) continue;
    const desc = activeSessionOf(tab.navigation);
    if (!desc) continue;
    const slots = [desc.inputs.left, desc.inputs.right, desc.inputs.base, desc.inputs.output];
    const hit = slots.some((inp) => {
      if (!inp?.path) return false;
      if (targetPaths.has(inp.path)) return true;
      if (inp.path.startsWith(plan.targetRoot + "/")) return true;
      return false;
    });
    if (hit) {
      affected.push(tab.title || desc.title || "Unsaved tab");
    }
  }
  return affected;
}

export function PatchView({ session, onUpdateSession, onOpen }: ViewProps) {
  const isLocked = Boolean(session.readOnly);
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(session.inputs.left?.path));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(session.inputs.right?.path));
  const [unrestorable] = useState(() =>
    deadDisplayNames([session.inputs.left?.path, session.inputs.right?.path])
  );

  // Target root folder for apply workflow (persisted in session.options.targetRoot when alive).
  const [targetRoot, setTargetRoot] = useState<string>(() => {
    const saved = typeof session.options?.targetRoot === "string" ? session.options.targetRoot : "";
    return aliveOrEmpty(saved);
  });

  // Patch source state
  const [patchText, setPatchText] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const { error: loadError, setError: setLoadError } = useSessionFeedback({
    sessionId: `${session.id}:load`,
    category: "comparison",
    operation: "patch.load",
    onRetry: () => setReloadTick((n) => n + 1),
    onReload: () => setReloadTick((n) => n + 1),
  });

  // Controls
  const [strip, setStrip] = useState<number>(() =>
    typeof session.options?.strip === "number" ? session.options.strip : 1
  );
  const [stripUserSet, setStripUserSet] = useState(typeof session.options?.strip === "number");
  const [reverse, setReverse] = useState<boolean>(Boolean(session.options?.reverse));
  const [fuzzWhitespace, setFuzzWhitespace] = useState<boolean>(
    Boolean(session.options?.fuzzWhitespace)
  );
  const [offset, setOffset] = useState<number>(() =>
    typeof session.options?.offset === "number"
      ? session.options.offset
      : DEFAULT_APPLY_OPTIONS.offset
  );
  const [ignoreLineEndings, setIgnoreLineEndings] = useState<boolean>(true);
  const [applyRenames, setApplyRenames] = useState<boolean>(false);
  const [collapseContext, setCollapseContext] = useState<boolean>(true);

  // Selection & navigation
  const [selectedFileIdx, setSelectedFileIdx] = useState(0);
  const [mainMode, setMainMode] = useState<MainMode>("patch");
  const [previewFormat, setPreviewFormat] = useState<PreviewFormat>("side-by-side");
  const [skippedHunks, setSkippedHunks] = useState<Map<number, Set<number>>>(() => new Map());
  const [highlightedHunk, setHighlightedHunk] = useState<{ fileIdx: number; hunkIdx: number } | null>(
    null
  );

  // Dry-run & apply state
  const [plan, setPlan] = useState<PatchApplyPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const { error: actionError, setError: setActionError } = useSessionFeedback({
    sessionId: session.id,
    category: "save",
    operation: "patch.apply",
  });
  const [lastSummary, setLastSummary] = useState<PatchCommitSummary | null>(null);
  const [retainedRejects, setRetainedRejects] = useState<RejectFile | null>(null);
  const [showRejectsModal, setShowRejectsModal] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{
    filesToCreate: string[];
    filesToDelete: string[];
    dirtyTabs: string[];
  } | null>(null);

  const hunkRefs = useRef<Map<string, HTMLElement>>(new Map());
  const primaryPatchPath = leftPath || rightPath;

  useReportSource(session.id, () => {
    if (patchSet.files.length === 0 && patchSet.errors.length === 0) return null;
    return {
      kind: "patch",
      input: {
        patchSet,
        plan,
        commitSummary: lastSummary,
        leftPath: targetRoot || undefined,
        rightPath: primaryPatchPath || undefined,
        strip,
        sessionName: session.title,
      },
    };
  });

  // Load patch text from provider.
  useEffect(() => {
    void reloadTick;
    let cancelled = false;
    if (!primaryPatchPath) {
      setPatchText("");
      setLoadError(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    void readFileText(primaryPatchPath)
      .then((text) => {
        if (!cancelled) setPatchText(text);
      })
      .catch((e) => {
        if (!cancelled) {
          setPatchText("");
          setLoadError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [primaryPatchPath, reloadTick]);

  const patchSet: PatchSet = useMemo(() => {
    if (!patchText) return { files: [], errors: [] };
    return parsePatch(patchText);
  }, [patchText]);

  const summaryStats = useMemo(() => patchStats(patchSet), [patchSet]);

  // Auto-detect default strip level when a new patch is loaded unless user explicitly changed it.
  useEffect(() => {
    if (!stripUserSet && patchSet.files.length > 0) {
      setStrip(defaultStrip(patchSet));
    }
    setSelectedFileIdx((prev) => (prev < patchSet.files.length ? prev : 0));
    setSkippedHunks(new Map());
  }, [patchSet, stripUserSet]);

  // Persist lightweight options in session descriptor.
  useEffect(() => {
    onUpdateSession({
      options: {
        targetRoot: targetRoot || undefined,
        strip,
        reverse,
        fuzzWhitespace,
        offset,
      },
    });
  }, [targetRoot, strip, reverse, fuzzWhitespace, offset, onUpdateSession]);

  // Dry-run planner whenever patch, targetRoot, or apply options change.
  const runPlan = useCallback(
    async (signal?: AbortSignal) => {
      if (!targetRoot || patchSet.files.length === 0) {
        setPlan(null);
        return;
      }
      setPlanning(true);
      setActionError(null);
      try {
        const nextPlan = await planPatchApply(patchSet, targetRoot, {
          strip,
          reverse,
          fuzzWhitespace,
          offset,
          ignoreLineEndings,
          applyRenames,
          skippedHunks,
          keepGoing: true,
          signal,
        });
        if (!signal?.aborted) {
          setPlan(nextPlan);
        }
      } catch (e) {
        if (!signal?.aborted) {
          setPlan(null);
          setActionError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (!signal?.aborted) setPlanning(false);
      }
    },
    [
      targetRoot,
      patchSet,
      strip,
      reverse,
      fuzzWhitespace,
      offset,
      ignoreLineEndings,
      applyRenames,
      skippedHunks,
    ]
  );

  useEffect(() => {
    const controller = new AbortController();
    void runPlan(controller.signal);
    return () => controller.abort();
  }, [runPlan]);

  const selectedFile = patchSet.files[selectedFileIdx] ?? null;
  const selectedPlan = plan?.files[selectedFileIdx] ?? null;
  const activeRejects = plan?.combinedRejects ?? retainedRejects;

  // All rejected hunk coordinates across all files for "Next Rejected".
  const rejectedCoords = useMemo(() => {
    if (!plan) return [];
    const list: Array<{ fileIdx: number; hunkIdx: number }> = [];
    plan.files.forEach((fp, fi) => {
      fp.applyResult?.hunks.forEach((hr) => {
        if (hr.status === "rejected") list.push({ fileIdx: fi, hunkIdx: hr.index });
      });
    });
    return list;
  }, [plan]);

  const jumpToNextRejected = useCallback(() => {
    if (rejectedCoords.length === 0) return;
    let nextIdx = 0;
    if (highlightedHunk) {
      const cur = rejectedCoords.findIndex(
        (c) => c.fileIdx === highlightedHunk.fileIdx && c.hunkIdx === highlightedHunk.hunkIdx
      );
      if (cur >= 0) nextIdx = (cur + 1) % rejectedCoords.length;
    }
    const target = rejectedCoords[nextIdx];
    setSelectedFileIdx(target.fileIdx);
    setMainMode("patch");
    setHighlightedHunk(target);
    requestAnimationFrame(() => {
      const el = hunkRefs.current.get(`${target.fileIdx}:${target.hunkIdx}`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }, [rejectedCoords, highlightedHunk]);

  // Keyboard shortcuts: Alt+Down/Up to cycle hunks, Alt+R for next rejected.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.key.toLowerCase() === "r" && rejectedCoords.length > 0) {
        e.preventDefault();
        jumpToNextRejected();
        return;
      }
      if (!selectedFile || selectedFile.hunks.length === 0) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const cur =
          highlightedHunk && highlightedHunk.fileIdx === selectedFileIdx
            ? highlightedHunk.hunkIdx
            : -1;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const next =
          cur === -1
            ? delta > 0
              ? 0
              : selectedFile.hunks.length - 1
            : (cur + delta + selectedFile.hunks.length) % selectedFile.hunks.length;
        setHighlightedHunk({ fileIdx: selectedFileIdx, hunkIdx: next });
        requestAnimationFrame(() => {
          const el = hunkRefs.current.get(`${selectedFileIdx}:${next}`);
          el?.scrollIntoView({ behavior: "smooth", block: "center" });
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedFile, selectedFileIdx, highlightedHunk, rejectedCoords.length, jumpToNextRejected]);

  const handleLeftChange = (p: string) => {
    setLeftPath(p);
    setStripUserSet(false);
    setLastSummary(null);
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { left: makeSessionInput("left", p, undefined, "file") } : { left: undefined }),
      },
    });
  };

  const handleRightChange = (p: string) => {
    setRightPath(p);
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { right: makeSessionInput("right", p, undefined, "file") } : { right: undefined }),
      },
    });
  };

  const handlePickTargetFolder = async () => {
    const picked = await pickFolder("Select target folder to apply patch");
    if (picked) {
      setTargetRoot(picked);
      setLastSummary(null);
      setActionError(null);
    }
  };

  const handleToggleSkipHunk = (hunkIdx: number) => {
    setSkippedHunks((prev) => {
      const next = new Map(prev);
      const set = new Set(next.get(selectedFileIdx) ?? []);
      if (set.has(hunkIdx)) set.delete(hunkIdx);
      else set.add(hunkIdx);
      if (set.size === 0) next.delete(selectedFileIdx);
      else next.set(selectedFileIdx, set);
      return next;
    });
  };

  const handleCopyHunk = (hunk: PatchHunk) => {
    const txt = formatHunk(hunk) + "\n";
    void navigator.clipboard?.writeText(txt).catch(() => {});
  };

  const executeCommit = async (confirmCreate: boolean, confirmDelete: boolean) => {
    if (!plan) return;
    setApplying(true);
    setActionError(null);
    try {
      const summary = await commitPatchPlan(plan, {
        locked: isLocked,
        confirmCreate,
        confirmDelete,
      });
      setLastSummary(summary);
      if (summary.rejects) setRetainedRejects(summary.rejects);
      // Refresh dry-run plan so applied files immediately report "Already applied".
      await runPlan();
    } catch (e) {
      if (e instanceof SessionLockedError || e instanceof PatchApplyError) {
        setActionError(e.message);
      } else {
        setActionError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setApplying(false);
    }
  };

  const handleRequestApply = () => {
    if (!plan || isLocked) return;
    const dirtyTabs = findOverlappingDirtyTabs(plan);
    if (plan.requiresCreateConfirm || plan.requiresDeleteConfirm || dirtyTabs.length > 0) {
      setPendingConfirm({
        filesToCreate: plan.filesToCreate,
        filesToDelete: plan.filesToDelete,
        dirtyTabs,
      });
      return;
    }
    void executeCommit(false, false);
  };

  const handleConfirmApply = () => {
    const req = pendingConfirm;
    setPendingConfirm(null);
    if (!req) return;
    void executeCommit(req.filesToCreate.length > 0, req.filesToDelete.length > 0);
  };

  const handleSaveRejects = async () => {
    if (!activeRejects) return;
    await saveTextToFile(null, activeRejects.path.split("/").pop() || "patch.rej", activeRejects.text);
  };

  // Side-by-side diff of target vs proposed result in Preview mode.
  const previewDiffResult = useMemo(() => {
    if (mainMode !== "preview" || !selectedPlan) return null;
    if (selectedPlan.action === "delete") {
      return diffText(selectedPlan.snapshot?.content ?? "", "");
    }
    if (selectedPlan.action === "rename" && selectedPlan.proposedContent !== null) {
      return diffText(selectedPlan.oldSnapshot?.content ?? "", selectedPlan.proposedContent);
    }
    if (selectedPlan.proposedContent === null) return null;
    return diffText(selectedPlan.snapshot?.content ?? "", selectedPlan.proposedContent);
  }, [mainMode, selectedPlan]);

  const mutatingCount = plan ? plan.files.filter((f) => f.willMutate).length : 0;
  const applyDisabled =
    isLocked || !plan || !plan.writable || mutatingCount === 0 || applying || planning;

  const openAsText = () => {
    onOpen(createSession(session.inputs, { view: "text", formatId: session.formatId }));
  };

  const openAsHex = () => {
    onOpen(createSession(session.inputs, { view: "hex", formatId: "hex.binary" }));
  };

  return (
    <ComparisonShell
      type="patch"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={handleLeftChange}
      onRightPathChange={rightPath ? handleRightChange : undefined}
      readOnly={isLocked}
      loading={loading || planning || applying}
      onRefresh={() => {
        setReloadTick((t) => t + 1);
        void runPlan();
      }}
      toolbar={
        <>
          <ToolButton
            title="Select target folder for dry-run preview and patch apply"
            onClick={() => void handlePickTargetFolder()}
          >
            <span data-testid="patch-pick-target-btn" className="flex items-center gap-1">
              <FolderOpen size={14} />
              {targetRoot ? displayName(targetRoot) : "Apply to folder…"}
            </span>
          </ToolButton>
          {targetRoot && (
            <button
              type="button"
              onClick={() => {
                setTargetRoot("");
                setPlan(null);
                setMainMode("patch");
              }}
              title="Clear target folder"
              aria-label="Clear target folder"
              className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text"
            >
              <X size={13} />
            </button>
          )}

          <ToolSeparator />

          <label className="flex items-center gap-1 text-xs text-bc-text-muted">
            <span>Strip</span>
            <select
              data-testid="patch-strip-select"
              aria-label="Strip path components"
              value={strip}
              onChange={(e) => {
                setStripUserSet(true);
                setStrip(Number(e.target.value));
              }}
              className="rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-xs text-bc-text"
            >
              {Array.from({ length: MAX_STRIP + 1 }, (_, n) => (
                <option key={n} value={n}>
                  -p{n}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-1 text-xs text-bc-text-muted">
            <span>Offset</span>
            <input
              type="number"
              min={0}
              max={10000}
              data-testid="patch-offset-input"
              aria-label="Offset search window"
              value={offset}
              onChange={(e) => setOffset(Math.max(0, Math.min(10000, Number(e.target.value) || 0)))}
              className="w-14 rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-xs text-bc-text tabular-nums"
            />
          </label>

          <ToolButton
            active={reverse}
            title="Apply patch in reverse (new → old)"
            onClick={() => setReverse((v) => !v)}
          >
            <span data-testid="patch-reverse-toggle" className="flex items-center gap-1">
              <RotateCcw size={13} /> Reverse
            </span>
          </ToolButton>

          <ToolButton
            active={fuzzWhitespace}
            title="Ignore whitespace differences when matching hunk context"
            onClick={() => setFuzzWhitespace((v) => !v)}
          >
            <span data-testid="patch-fuzz-toggle" className="flex items-center gap-1">
              Fuzz WS
            </span>
          </ToolButton>

          <ToolButton
            active={ignoreLineEndings}
            title="Ignore CRLF vs LF differences when matching context"
            onClick={() => setIgnoreLineEndings((v) => !v)}
          >
            Ignore EOL
          </ToolButton>

          <ToolButton
            active={applyRenames}
            title="Opt in to apply git renames as copy + delete"
            onClick={() => setApplyRenames((v) => !v)}
          >
            <span data-testid="patch-renames-toggle" className="flex items-center gap-1">
              <ArrowLeftRight size={13} /> Renames
            </span>
          </ToolButton>

          <ToolSeparator />

          <div className="segmented" role="tablist" aria-label="Patch view mode">
            <button
              type="button"
              role="tab"
              aria-selected={mainMode === "patch"}
              data-testid="patch-mode-patch"
              onClick={() => setMainMode("patch")}
              className={clsx(
                "flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium",
                mainMode === "patch"
                  ? "bg-bc-panel text-bc-text shadow-xs"
                  : "text-bc-text-muted hover:text-bc-text"
              )}
            >
              <FileDiff size={13} /> Patch
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mainMode === "preview"}
              data-testid="patch-mode-preview"
              disabled={!plan}
              onClick={() => setMainMode("preview")}
              className={clsx(
                "flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium disabled:opacity-40",
                mainMode === "preview"
                  ? "bg-bc-panel text-bc-text shadow-xs"
                  : "text-bc-text-muted hover:text-bc-text"
              )}
            >
              <Eye size={13} /> Preview
            </button>
          </div>

          <ToolButton
            active={collapseContext}
            title="Collapse long unchanged context blocks"
            onClick={() => setCollapseContext((v) => !v)}
          >
            Collapse ctx
          </ToolButton>

          {rejectedCoords.length > 0 && (
            <ToolButton
              title="Jump to next rejected hunk (Alt+R)"
              onClick={jumpToNextRejected}
            >
              <span data-testid="patch-next-rejected-btn" className="flex items-center gap-1 text-bc-diff">
                <SkipForward size={13} /> Next Rejected ({rejectedCoords.length})
              </span>
            </ToolButton>
          )}

          {activeRejects && (
            <ToolButton
              title="Inspect, copy, or save rejected hunks (.rej)"
              onClick={() => setShowRejectsModal(true)}
            >
              <span data-testid="patch-rejects-btn" className="flex items-center gap-1 text-bc-diff">
                <AlertTriangle size={13} /> Rejects (.rej)
              </span>
            </ToolButton>
          )}

          <div className="ml-auto flex items-center gap-1">
            {leftPath && rightPath && (
              <ToolButton title="Open in Text Compare" onClick={openAsText}>
                <FileText size={14} /> Text
              </ToolButton>
            )}
            {primaryPatchPath && (
              <ToolButton title="Open in Hex Compare" onClick={openAsHex}>
                <Binary size={14} /> Hex
              </ToolButton>
            )}
            <button
              type="button"
              data-testid="patch-apply-btn"
              disabled={applyDisabled}
              title={
                isLocked
                  ? LOCKED_TOOLTIP
                  : !targetRoot
                    ? "Choose a target folder first"
                    : plan && !plan.writable
                      ? "Selected folder is read-only"
                      : mutatingCount === 0
                        ? "No pending file changes to apply"
                        : `Apply changes to ${mutatingCount} file(s)`
              }
              onClick={handleRequestApply}
              className="btn-primary flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold text-white"
            >
              <Play size={12} />
              {applying ? "Applying…" : `Apply Patch${mutatingCount > 0 ? ` (${mutatingCount})` : ""}`}
            </button>
          </div>
        </>
      }
      footer={
        <div className="flex flex-wrap items-center gap-4">
          <span>
            {summaryStats.files} file{summaryStats.files === 1 ? "" : "s"} · {summaryStats.hunks} hunk
            {summaryStats.hunks === 1 ? "" : "s"} ·{" "}
            <span className="text-bc-equal">+{summaryStats.added}</span>{" "}
            <span className="text-bc-diff">-{summaryStats.removed}</span>
          </span>
          {targetRoot && (
            <span>
              Target: <span className="font-medium text-bc-text">{displayName(targetRoot)}</span>
              {plan && !plan.writable ? " (read-only)" : ""}
            </span>
          )}
          {plan && (
            <span data-testid="patch-plan-stats">
              Dry-run: {plan.stats.hunksApplied} apply
              {plan.stats.hunksOffset > 0 ? `, ${plan.stats.hunksOffset} offset` : ""}
              {plan.stats.hunksFuzz > 0 ? `, ${plan.stats.hunksFuzz} fuzz` : ""}
              {plan.stats.hunksAlreadyApplied > 0 ? `, ${plan.stats.hunksAlreadyApplied} already applied` : ""}
              {plan.stats.hunksRejected > 0 ? `, ${plan.stats.hunksRejected} rejected` : ""}
            </span>
          )}
        </div>
      }
    >
      <div className="flex h-full flex-col" data-view-kind="patch">
        <RestoreBanner names={unrestorable} />

        {/* Global errors & parse diagnostics */}
        {(loadError || actionError || patchSet.errors.length > 0) && (
          <div
            role="alert"
            data-testid="patch-diagnostics-banner"
            className="space-y-1 border-b border-bc-diff/40 bg-bc-diff/10 px-4 py-2 text-xs text-bc-diff"
          >
            {loadError && <div>{loadError}</div>}
            {actionError && <div>{actionError}</div>}
            {patchSet.errors.map((err, idx) => (
              <div key={idx}>
                {err.line ? `Line ${err.line}: ` : ""}
                {err.message}
              </div>
            ))}
          </div>
        )}

        {/* After-apply summary banner */}
        {lastSummary && (
          <div
            role="status"
            data-testid="patch-apply-summary"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-bc-equal/40 bg-bc-equal/10 px-4 py-2 text-xs text-bc-text"
          >
            <div className="flex items-center gap-2">
              <CheckCircle2 size={15} className="shrink-0 text-bc-equal" />
              <span>
                Applied patch: {lastSummary.stats.filesModified} modified,{" "}
                {lastSummary.stats.filesCreated} created, {lastSummary.stats.filesDeleted} deleted,{" "}
                {lastSummary.stats.filesRenamed} renamed
                {lastSummary.stats.hunksRejected > 0
                  ? ` (${lastSummary.stats.hunksRejected} hunk(s) rejected)`
                  : ""}
                .
              </span>
            </div>
            <div className="flex items-center gap-2">
              {lastSummary.rejects && (
                <button
                  type="button"
                  onClick={() => setShowRejectsModal(true)}
                  className="rounded border border-bc-diff/40 bg-bc-diff/10 px-2 py-0.5 text-[11px] font-medium text-bc-diff"
                >
                  Inspect .rej
                </button>
              )}
              <button
                type="button"
                onClick={() => setLastSummary(null)}
                aria-label="Dismiss apply summary"
                className="rounded p-0.5 text-bc-text-muted hover:text-bc-text"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        {/* Main split: file list + side-by-side / preview pane */}
        {!primaryPatchPath ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-sm text-bc-text-muted">
            <FileDiff size={28} className="opacity-50" />
            <p>Select a `.patch` or `.diff` file above to inspect and apply hunks.</p>
          </div>
        ) : patchSet.files.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-bc-text-muted">
            {loading ? "Loading patch…" : "No patch entries to display."}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Multi-file sidebar */}
            <aside
              data-testid="patch-file-list"
              aria-label="Patch files"
              className="flex w-72 shrink-0 flex-col border-r border-bc-border bg-bc-panel/40"
            >
              <div className="border-b border-bc-border px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-bc-text-muted">
                Files ({patchSet.files.length})
              </div>
              <div className="flex-1 overflow-auto divide-y divide-bc-border/40">
                {patchSet.files.map((f, idx) => {
                  const active = idx === selectedFileIdx;
                  const fp = plan?.files[idx];
                  const disp = fileDisplayPath(f, strip);
                  const counts = fileChangeCounts(f);
                  const hasPathBlock = Boolean(disp.error || fp?.status === "security-error");
                  return (
                    <button
                      key={idx}
                      type="button"
                      data-testid={`patch-file-item-${idx}`}
                      onClick={() => setSelectedFileIdx(idx)}
                      className={clsx(
                        "flex w-full flex-col gap-1 px-3 py-2 text-left text-xs transition-colors",
                        active ? "bg-bc-blue/10" : "hover:bg-bc-panel/80"
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span
                          className={clsx(
                            "truncate font-mono text-[11px] font-medium",
                            hasPathBlock ? "text-bc-diff" : "text-bc-text"
                          )}
                          title={disp.label}
                        >
                          {disp.label}
                        </span>
                        <FileStatusPill plan={fp} />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-bc-text-muted">
                        {f.meta.isNew && (
                          <span className="rounded bg-bc-equal/15 px-1 text-bc-equal">NEW</span>
                        )}
                        {f.meta.isDeleted && (
                          <span className="rounded bg-bc-diff/15 px-1 text-bc-diff">DEL</span>
                        )}
                        {f.meta.isRename && (
                          <span className="rounded bg-bc-blue/15 px-1 text-bc-blue">RENAME</span>
                        )}
                        {f.meta.isBinary && (
                          <span className="rounded bg-bc-border px-1">BIN</span>
                        )}
                        {f.errors.length > 0 && (
                          <span className="text-bc-diff">{f.errors.length} diag</span>
                        )}
                        <span className="ml-auto font-mono">
                          <span className="text-bc-equal">+{counts.added}</span>{" "}
                          <span className="text-bc-diff">-{counts.removed}</span>
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>

            {/* Right detail pane */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              {selectedFile && (
                <>
                  {/* File header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bc-border bg-bc-panel/50 px-4 py-2 text-xs">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          data-testid="patch-selected-path"
                          className="truncate font-mono font-semibold text-bc-text"
                        >
                          {selectedPlan?.resolvedPath ?? fileDisplayPath(selectedFile, strip).label}
                        </span>
                        {selectedPlan && <FileStatusPill plan={selectedPlan} />}
                        {selectedFile.meta.isRename && selectedFile.oldPath && selectedFile.newPath && (
                          <span className="font-mono text-[11px] text-bc-text-muted">
                            ({selectedFile.oldPath} → {selectedFile.newPath})
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-3 text-[11px] text-bc-text-muted">
                        {selectedFile.meta.index && <span>index {selectedFile.meta.index}</span>}
                        {selectedFile.meta.oldMode && <span>old mode {selectedFile.meta.oldMode}</span>}
                        {selectedFile.meta.newMode && <span>new mode {selectedFile.meta.newMode}</span>}
                        {selectedFile.crlf && <span>CRLF</span>}
                      </div>
                    </div>

                    {mainMode === "preview" && selectedPlan && (
                      <div className="segmented">
                        <button
                          type="button"
                          data-testid="preview-format-sbs"
                          onClick={() => setPreviewFormat("side-by-side")}
                          className={clsx(
                            "rounded-md px-2 py-0.5 text-[11px] font-medium",
                            previewFormat === "side-by-side"
                              ? "bg-bc-panel text-bc-text shadow-xs"
                              : "text-bc-text-muted"
                          )}
                        >
                          Side-by-Side
                        </button>
                        <button
                          type="button"
                          data-testid="preview-format-unified"
                          onClick={() => setPreviewFormat("unified")}
                          className={clsx(
                            "rounded-md px-2 py-0.5 text-[11px] font-medium",
                            previewFormat === "unified"
                              ? "bg-bc-panel text-bc-text shadow-xs"
                              : "text-bc-text-muted"
                          )}
                        >
                          Unified Diff
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Per-file security / error / parse diagnostics */}
                  {(() => {
                    const pathCheck = fileDisplayPath(selectedFile, strip);
                    const secMsg =
                      selectedPlan?.status === "security-error"
                        ? selectedPlan.error
                        : pathCheck.error;
                    return (
                      <>
                        {secMsg && (
                          <div
                            role="alert"
                            data-testid="patch-security-error"
                            className="flex items-center gap-2 border-b border-bc-diff/40 bg-bc-diff/10 px-4 py-2 text-xs text-bc-diff"
                          >
                            <ShieldAlert size={15} className="shrink-0" />
                            <span>{secMsg}</span>
                          </div>
                        )}
                        {selectedPlan?.error && selectedPlan.status !== "security-error" && (
                          <div
                            role="alert"
                            data-testid="patch-file-error"
                            className="flex items-center gap-2 border-b border-amber-400/40 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200"
                          >
                            <AlertTriangle size={14} className="shrink-0" />
                            <span>{selectedPlan.error}</span>
                          </div>
                        )}
                        {selectedFile.errors.length > 0 && (
                          <div
                            role="alert"
                            data-testid="patch-file-diagnostics"
                            className="space-y-0.5 border-b border-amber-400/40 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200"
                          >
                            {selectedFile.errors.map((err, i) => (
                              <div key={i}>
                                {err.line ? `Line ${err.line}: ` : ""}
                                {err.message}
                              </div>
                            ))}
                          </div>
                        )}
                      </>
                    );
                  })()}

                  {/* Main body: Patch hunks OR Target Preview */}
                  <div className="flex-1 overflow-auto p-4">
                    {mainMode === "patch" ? (
                      selectedFile.hunks.length === 0 ? (
                        <div className="rounded-lg border border-dashed border-bc-border p-6 text-center text-xs text-bc-text-muted">
                          {selectedFile.meta.isBinary
                            ? "Binary patch cannot be displayed or applied in Patch View."
                            : selectedFile.meta.isRename
                              ? "Pure rename with no content hunks."
                              : "No hunks in this file entry."}
                        </div>
                      ) : (
                        <div className="space-y-4">
                          {selectedFile.hunks.map((hunk, hi) => (
                            <PatchHunkView
                              key={`${selectedFileIdx}-${hi}`}
                              hunk={hunk}
                              hunkIndex={hi}
                              hunkResult={selectedPlan?.applyResult?.hunks[hi]}
                              skipped={Boolean(skippedHunks.get(selectedFileIdx)?.has(hi))}
                              collapseContext={collapseContext}
                              highlighted={
                                highlightedHunk?.fileIdx === selectedFileIdx &&
                                highlightedHunk?.hunkIdx === hi
                              }
                              onToggleSkip={handleToggleSkipHunk}
                              onCopyHunk={handleCopyHunk}
                              hunkRef={(el) => {
                                const key = `${selectedFileIdx}:${hi}`;
                                if (el) hunkRefs.current.set(key, el);
                                else hunkRefs.current.delete(key);
                              }}
                            />
                          ))}
                        </div>
                      )
                    ) : !selectedPlan ? (
                      <div className="rounded-lg border border-dashed border-bc-border p-6 text-center text-xs text-bc-text-muted">
                        Choose a target folder with &ldquo;Apply to folder…&rdquo; to preview changes.
                      </div>
                    ) : previewFormat === "unified" ? (
                      selectedPlan.unifiedDiff ? (
                        <pre
                          data-testid="patch-preview-unified"
                          className="overflow-auto rounded-lg border border-bc-border bg-bc-panel/60 p-3 font-mono text-xs leading-5"
                        >
                          {selectedPlan.unifiedDiff.split("\n").map((line, i) => (
                            <div
                              key={i}
                              className={clsx(
                                "px-1",
                                line.startsWith("+") && !line.startsWith("+++") && "diff-added-right",
                                line.startsWith("-") && !line.startsWith("---") && "diff-deleted-left",
                                line.startsWith("@@") && "bg-bc-blue/10 text-bc-blue"
                              )}
                            >
                              {line || "\u00a0"}
                            </div>
                          ))}
                        </pre>
                      ) : (
                        <div className="rounded-lg border border-dashed border-bc-border p-6 text-center text-xs text-bc-text-muted">
                          No content changes for this file ({selectedPlan.status}).
                        </div>
                      )
                    ) : previewDiffResult ? (
                      <div
                        data-testid="patch-preview-sbs"
                        className="overflow-hidden rounded-lg border border-bc-border bg-bc-panel/40"
                      >
                        <div className="grid grid-cols-2 divide-x divide-bc-border border-b border-bc-border bg-bc-panel px-3 py-1.5 text-[11px] font-semibold text-bc-text-muted">
                          <div>Current Target ({selectedPlan.resolvedOldPath ?? selectedPlan.resolvedPath})</div>
                          <div className="pl-2">
                            Proposed Result ({selectedPlan.action === "delete" ? "/dev/null" : selectedPlan.resolvedPath})
                          </div>
                        </div>
                        <div className="divide-y divide-bc-border/20 font-mono text-xs leading-5">
                          {previewDiffResult.lines.slice(0, 2000).map((row, idx) => (
                            <div key={idx} className="grid grid-cols-2 divide-x divide-bc-border/60">
                              <div
                                className={clsx(
                                  "flex min-w-0",
                                  row.change_type === "deleted"
                                    ? "diff-deleted-left"
                                    : row.change_type === "modified"
                                      ? "diff-modified-left"
                                      : row.left_content === null
                                        ? "diff-eof-crosshatch"
                                        : "diff-equal"
                                )}
                              >
                                <span className="w-11 shrink-0 select-none border-r border-bc-border/40 pr-2 text-right text-[11px] text-bc-text-muted tabular-nums">
                                  {row.line_number_left ?? ""}
                                </span>
                                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2">
                                  {renderInlineSegments(row.left_content, "left", row.inline_diffs)}
                                </span>
                              </div>
                              <div
                                className={clsx(
                                  "flex min-w-0",
                                  row.change_type === "inserted"
                                    ? "diff-added-right"
                                    : row.change_type === "modified"
                                      ? "diff-modified-right"
                                      : row.right_content === null
                                        ? "diff-eof-crosshatch"
                                        : "diff-equal"
                                )}
                              >
                                <span className="w-11 shrink-0 select-none border-r border-bc-border/40 pr-2 text-right text-[11px] text-bc-text-muted tabular-nums">
                                  {row.line_number_right ?? ""}
                                </span>
                                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2">
                                  {renderInlineSegments(row.right_content, "right", row.inline_diffs)}
                                </span>
                              </div>
                            </div>
                          ))}
                          {previewDiffResult.lines.length > 2000 && (
                            <div className="px-3 py-2 text-center font-sans text-xs text-bc-text-muted">
                              Preview truncated to first 2,000 rows ({previewDiffResult.lines.length} total). Switch to Unified Diff to inspect all changes.
                            </div>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-lg border border-dashed border-bc-border p-6 text-center text-xs text-bc-text-muted">
                        No preview diff available ({selectedPlan.error ?? selectedPlan.status}).
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {pendingConfirm && (
        <PatchConfirmDialog
          filesToCreate={pendingConfirm.filesToCreate}
          filesToDelete={pendingConfirm.filesToDelete}
          dirtyTabs={pendingConfirm.dirtyTabs}
          onConfirm={handleConfirmApply}
          onCancel={() => setPendingConfirm(null)}
        />
      )}

      {showRejectsModal && activeRejects && (
        <PatchRejectsModal
          rejects={activeRejects}
          onCopy={() => {
            void navigator.clipboard?.writeText(activeRejects.text).catch(() => {});
          }}
          onSave={handleSaveRejects}
          onClose={() => setShowRejectsModal(false)}
        />
      )}
    </ComparisonShell>
  );
}

export default PatchView;
