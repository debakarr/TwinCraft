import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  Loader2,
  Play,
  ShieldCheck,
  Square,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { clsx } from "clsx";
import { PathPicker } from "@/components/PathPicker";
import { useSessionFeedback } from "@/components/feedback";
import {
  createProviderPathResolver,
  parseAndValidateRecipe,
  runRecipe,
  type RecipeLogger,
  type RecipeResult,
  type StepProgressEvent,
} from "@/lib/automation";
import { requestConfirmation } from "@/lib/commands";
import { fsRegistry } from "@/lib/fs";
import { useT } from "@/lib/i18n";
import { JobManager } from "@/lib/jobs";
import { DEFAULT_STARTER_RECIPE, useAutomationStore } from "@/stores/automationStore";

function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function updateRecipeDefaultsInJson(
  rawText: string,
  side: "left" | "right",
  value: string
): string | null {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const prevDefaults =
      parsed.defaults && typeof parsed.defaults === "object" && !Array.isArray(parsed.defaults)
        ? (parsed.defaults as Record<string, unknown>)
        : {};
    return JSON.stringify(
      {
        ...parsed,
        defaults: {
          ...prevDefaults,
          [side]: value,
        },
      },
      null,
      2
    );
  } catch {
    return null;
  }
}

export function RecipesModal() {
  const tr = useT();
  const open = useAutomationStore((s) => s.recipesOpen);
  const recipeText = useAutomationStore((s) => s.recipeText);
  const setRecipeText = useAutomationStore((s) => s.setRecipeText);
  const closeRecipesModal = useAutomationStore((s) => s.closeRecipesModal);

  const [dryRun, setDryRun] = useState(true);
  const [confirmDestructive, setConfirmDestructive] = useState(false);
  const [leftOverride, setLeftOverride] = useState("");
  const [rightOverride, setRightOverride] = useState("");
  const [running, setRunning] = useState(false);
  const [stepStates, setStepStates] = useState<Record<string, StepProgressEvent["status"]>>({});
  const [runResult, setRunResult] = useState<RecipeResult | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const runRef = useRef<() => Promise<void>>(async () => {});

  const feedback = useSessionFeedback({
    sessionId: "automation-recipes",
    category: "system",
    operation: "automation.recipe",
    onRetry: () => runRef.current(),
  });

  const validation = useMemo(() => parseAndValidateRecipe(recipeText), [recipeText]);

  // Keep PathPicker defaults synchronized when recipe is valid JSON
  useEffect(() => {
    if (validation.valid && validation.recipe) {
      setLeftOverride(validation.recipe.defaults?.left ?? "");
      setRightOverride(validation.recipe.defaults?.right ?? "");
    }
  }, [validation]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) {
        closeRecipesModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, running, closeRecipesModal]);

  const handleLoadFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      try {
        const text = await file.text();
        setRecipeText(text);
        setRunResult(null);
        setStepStates({});
        feedback.setError(null);
      } catch (err) {
        feedback.setError(err, { operation: "automation.recipe.load" });
      }
    },
    [setRecipeText, feedback]
  );

  const handlePathChange = useCallback(
    (side: "left" | "right", nextVal: string) => {
      if (side === "left") setLeftOverride(nextVal);
      else setRightOverride(nextVal);
      const updated = updateRecipeDefaultsInJson(recipeText, side, nextVal);
      if (updated !== null) {
        setRecipeText(updated);
      }
    },
    [recipeText, setRecipeText]
  );

  const handleRun = useCallback(async () => {
    const parsed = parseAndValidateRecipe(recipeText);
    if (!parsed.valid || !parsed.recipe) {
      feedback.setError(
        parsed.errors[0]?.message ?? tr("recipes.error.invalidSchema"),
        { operation: "automation.recipe.validate", toast: true }
      );
      return;
    }

    const recipe = {
      ...parsed.recipe,
      defaults: {
        ...(parsed.recipe.defaults ?? {}),
        ...(leftOverride.trim() ? { left: leftOverride.trim() } : {}),
        ...(rightOverride.trim() ? { right: rightOverride.trim() } : {}),
      },
    };

    const effectiveDryRun = dryRun || Boolean(recipe.dryRun);
    if (!effectiveDryRun && (parsed.hasMutatingSteps || parsed.hasDestructiveSteps)) {
      if (!confirmDestructive) {
        feedback.setError(tr("recipes.error.confirmRequired"), {
          operation: "automation.recipe.confirm",
          toast: true,
        });
        return;
      }
      const ok = await requestConfirmation({
        title: tr("recipes.confirmDialog.title"),
        message: tr("recipes.confirmDialog.message", { name: recipe.name }),
        confirmLabel: tr("recipes.confirmDialog.confirm"),
        destructive: true,
      });
      if (!ok) return;
    }

    feedback.setError(null);
    setRunResult(null);
    setStepStates({});
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);

    const jobManager = new JobManager({ forceInline: true });
    const logger: RecipeLogger = {
      info: () => {},
      warn: () => {},
      error: () => {},
      progress: (ev) => {
        setStepStates((prev) => ({ ...prev, [ev.id]: ev.status }));
      },
    };

    try {
      const res = await runRecipe({
        recipe,
        runId: `ui_${Date.now().toString(36)}`,
        startedAt: Date.now(),
        dryRun: effectiveDryRun,
        confirmDestructive: !effectiveDryRun && confirmDestructive,
        confirmPermanentDelete: !effectiveDryRun && confirmDestructive,
        signal: controller.signal,
        steps: new Map(),
        logger,
        registry: fsRegistry,
        jobManager,
        pathResolver: createProviderPathResolver(fsRegistry),
        env: {},
      });
      setRunResult(res);
      if (res.status === "failed" && res.error) {
        feedback.setError(res.error.message, {
          operation: "automation.recipe.run",
          toast: true,
          onRetry: () => runRef.current(),
        });
      }
    } catch (err) {
      feedback.setError(err, {
        operation: "automation.recipe.run",
        toast: true,
        onRetry: () => runRef.current(),
      });
    } finally {
      jobManager.dispose();
      abortRef.current = null;
      setRunning(false);
    }
  }, [recipeText, leftOverride, rightOverride, dryRun, confirmDestructive, feedback, tr]);

  runRef.current = handleRun;

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  if (!open) return null;

  const reportStep = runResult?.steps.find(
    (s) => s.action === "report" && s.status === "done" && typeof s.data.content === "string"
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onClick={() => {
        if (!running) closeRecipesModal();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="recipes-modal-title"
        data-testid="recipes-modal"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-bc-border bg-bc-panel text-bc-text shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-bc-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FileCode2 size={18} className="text-bc-blue" />
            <h2 id="recipes-modal-title" className="text-base font-semibold">
              {tr("recipes.modal.title")}
            </h2>
          </div>
          <button
            type="button"
            data-testid="recipes-close-btn"
            onClick={closeRecipesModal}
            disabled={running}
            aria-label={tr("recipes.modal.closeAria")}
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-bc-text-muted">{tr("recipes.modal.subtitle")}</p>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.yml,.yaml"
                data-testid="recipes-file-input"
                className="hidden"
                onChange={(e) => {
                  void handleLoadFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                data-testid="recipes-load-file-btn"
                onClick={() => fileInputRef.current?.click()}
                disabled={running}
                className="toolbar-btn flex items-center gap-1.5 rounded-md border border-bc-border px-2.5 py-1 text-xs font-medium hover:border-bc-blue disabled:opacity-50"
              >
                <Upload size={13} /> {tr("recipes.action.loadFile")}
              </button>
              <button
                type="button"
                data-testid="recipes-reset-template-btn"
                onClick={() => {
                  setRecipeText(DEFAULT_STARTER_RECIPE);
                  setRunResult(null);
                  setStepStates({});
                  feedback.setError(null);
                }}
                disabled={running}
                className="toolbar-btn rounded-md border border-bc-border px-2.5 py-1 text-xs font-medium hover:border-bc-blue disabled:opacity-50"
              >
                {tr("recipes.action.starterTemplate")}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-bc-text-muted">
                {tr("recipes.field.defaultLeft")}
              </label>
              <PathPicker
                value={leftOverride}
                onChange={(val) => handlePathChange("left", val)}
                type="folder"
                placeholder={tr("recipes.field.defaultLeftPlaceholder")}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-bc-text-muted">
                {tr("recipes.field.defaultRight")}
              </label>
              <PathPicker
                value={rightOverride}
                onChange={(val) => handlePathChange("right", val)}
                type="folder"
                placeholder={tr("recipes.field.defaultRightPlaceholder")}
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor="recipes-json-editor" className="text-xs font-medium text-bc-text-muted">
                {tr("recipes.field.definition")}
              </label>
              <span
                data-testid="recipes-validation-badge"
                className={clsx(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                  validation.valid
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-red-500/15 text-red-700 dark:text-red-300"
                )}
              >
                {validation.valid ? (
                  <>
                    <CheckCircle2 size={12} />{" "}
                    {tr("recipes.validation.valid", {
                      count: validation.recipe?.steps.length ?? 0,
                    })}
                  </>
                ) : (
                  <>
                    <XCircle size={12} /> {tr("recipes.validation.invalid")}
                  </>
                )}
              </span>
            </div>
            <textarea
              id="recipes-json-editor"
              data-testid="recipes-editor"
              value={recipeText}
              onChange={(e) => {
                setRecipeText(e.target.value);
                setRunResult(null);
              }}
              disabled={running}
              rows={10}
              spellCheck={false}
              className="w-full rounded-lg border border-bc-border bg-bc-bg p-2.5 font-mono text-xs text-bc-text outline-none focus:border-bc-blue disabled:opacity-60"
            />
          </div>

          {!validation.valid && (
            <div
              data-testid="recipes-validation-errors"
              className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
            >
              {validation.errors.slice(0, 5).map((err, i) => (
                <div key={i}>
                  <span className="font-mono font-semibold">{err.path}</span>: {err.message}
                </div>
              ))}
            </div>
          )}

          {validation.valid && validation.recipe && (
            <div
              data-testid="recipes-step-list"
              className="rounded-lg border border-bc-border bg-bc-bg/60 p-3"
            >
              <div className="mb-2 text-xs font-semibold text-bc-text-muted">
                {tr("recipes.steps.heading")}
              </div>
              <ol className="space-y-1.5">
                {validation.recipe.steps.map((s, idx) => {
                  const res = runResult?.steps.find((r) => r.id === s.id);
                  const liveStatus = res?.status ?? stepStates[s.id];
                  return (
                    <li
                      key={s.id}
                      data-testid={`recipe-step-${s.id}`}
                      className="flex items-center justify-between gap-2 rounded border border-bc-border/60 bg-bc-panel px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="text-bc-text-muted">{idx + 1}.</span>
                        <span className="font-mono font-semibold">{s.id}</span>
                        <span className="rounded bg-bc-blue/10 px-1.5 py-0.5 font-mono text-[11px] text-bc-blue">
                          {s.action}
                        </span>
                        {(dryRun || s.dryRun) && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            {tr("recipes.badge.dryRun")}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {res && (
                          <span className="font-mono text-[11px] text-bc-text-muted">
                            {res.durationMs}ms
                          </span>
                        )}
                        {liveStatus && (
                          <span
                            data-testid={`recipe-step-status-${s.id}`}
                            className={clsx(
                              "rounded px-1.5 py-0.5 text-[11px] font-medium",
                              liveStatus === "done" && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                              liveStatus === "running" && "bg-bc-blue/15 text-bc-blue",
                              liveStatus === "skipped" && "bg-bc-border/60 text-bc-text-muted",
                              liveStatus === "failed" && "bg-red-500/15 text-red-700 dark:text-red-300",
                              liveStatus === "cancelled" && "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                            )}
                          >
                            {liveStatus}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-4 rounded-lg border border-bc-border bg-bc-bg/40 px-3 py-2.5 text-xs">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                data-testid="recipes-dryrun-checkbox"
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
                disabled={running}
              />
              <span className="font-medium">{tr("recipes.option.dryRun")}</span>
            </label>
            {!dryRun && (validation.hasMutatingSteps || validation.hasDestructiveSteps) && (
              <label className="flex cursor-pointer items-center gap-2 text-amber-800 dark:text-amber-200">
                <input
                  type="checkbox"
                  data-testid="recipes-confirm-destructive-checkbox"
                  checked={confirmDestructive}
                  onChange={(e) => setConfirmDestructive(e.target.checked)}
                  disabled={running}
                />
                <AlertTriangle size={13} className="shrink-0" />
                <span>{tr("recipes.option.confirmDestructive")}</span>
              </label>
            )}
          </div>

          {feedback.error && (
            <div
              role="alert"
              data-testid="recipes-error-banner"
              className="flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
            >
              <span>{feedback.error}</span>
              <button
                type="button"
                onClick={() => void handleRun()}
                disabled={running}
                className="rounded border border-red-500/40 px-2 py-0.5 font-medium hover:bg-red-500/15"
              >
                {tr("common.action.retry")}
              </button>
            </div>
          )}

          {runResult && (
            <div
              data-testid="recipes-result-panel"
              className="space-y-2 rounded-lg border border-bc-border bg-bc-bg/60 p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold">
                  <ShieldCheck size={14} className="text-bc-blue" />
                  <span>
                    {tr("recipes.result.summary", {
                      status: runResult.status,
                      completed: runResult.summary.completed,
                      total: runResult.summary.totalSteps,
                    })}
                  </span>
                </div>
                {reportStep && typeof reportStep.data.content === "string" && (
                  <button
                    type="button"
                    data-testid="recipes-download-report-btn"
                    onClick={() =>
                      downloadTextFile(
                        `${runResult.recipeName || "recipe"}-report.${String(reportStep.data.format ?? "txt")}`,
                        String(reportStep.data.content)
                      )
                    }
                    className="toolbar-btn flex items-center gap-1 rounded border border-bc-border px-2 py-1 font-medium hover:border-bc-blue"
                  >
                    <Download size={12} /> {tr("recipes.action.downloadReport")}
                  </button>
                )}
              </div>
              {reportStep && typeof reportStep.data.content === "string" && (
                <pre
                  data-testid="recipes-report-preview"
                  className="max-h-40 overflow-auto rounded border border-bc-border bg-bc-panel p-2 font-mono text-[11px]"
                >
                  {String(reportStep.data.content)}
                </pre>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-bc-border px-5 py-3">
          <button
            type="button"
            onClick={closeRecipesModal}
            disabled={running}
            className="rounded-lg border border-bc-border px-3 py-1.5 text-xs font-medium hover:border-bc-blue disabled:opacity-50"
          >
            {tr("common.action.dismiss")}
          </button>
          {running ? (
            <button
              type="button"
              data-testid="recipes-cancel-btn"
              onClick={handleCancel}
              className="flex items-center gap-1.5 rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-red-700"
            >
              <Square size={12} /> {tr("common.action.cancel")}
            </button>
          ) : (
            <button
              type="button"
              data-testid="recipes-run-btn"
              onClick={() => void handleRun()}
              disabled={!validation.valid}
              className="flex items-center gap-1.5 rounded-lg bg-bc-blue px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45"
            >
              {running ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
              {dryRun ? tr("recipes.action.dryRun") : tr("recipes.action.run")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
