import { useState, useEffect } from "react";
import { AlertTriangle, X } from "lucide-react";
import { basenameFsPath } from "@/lib/fs";
import { formatBytes, formatTimestamp } from "@/lib/format";
import type { OperationConflict, OverwritePolicy } from "@/lib/folder";
import { useT } from "@/lib/i18n";

export type ConflictRowDecision = "replace" | "skip";

export interface BatchConflictResolution {
  /** Per-opIndex decision for every conflict in the table. */
  decisions: Map<number, ConflictRowDecision>;
  /** Optional bulk policy applied to any subsequent conflicts. */
  policyForAll?: Exclude<OverwritePolicy, "ask">;
}

export interface FolderConflictDialogProps {
  conflicts: readonly OperationConflict[];
  onResolve: (resolution: BatchConflictResolution) => void;
  onCancel: () => void;
}

export function FolderConflictDialog({
  conflicts,
  onResolve,
  onCancel,
}: FolderConflictDialogProps) {
  const tr = useT();
  const statusLabel = (status: string | undefined): string => {
    switch (status) {
      case "equal":
        return tr("folder.status.equal");
      case "different":
        return tr("folder.status.different");
      case "left_newer":
        return tr("folder.status.leftNewer");
      case "right_newer":
        return tr("folder.status.rightNewer");
      default:
        return tr("folder.conflict.exists");
    }
  };
  const [decisions, setDecisions] = useState<Map<number, ConflictRowDecision>>(() => {
    const map = new Map<number, ConflictRowDecision>();
    for (const c of conflicts) {
      map.set(c.opIndex, "skip");
    }
    return map;
  });
  const [applyToAll, setApplyToAll] = useState(false);
  const [bulkPolicy, setBulkPolicy] = useState<Exclude<OverwritePolicy, "ask">>("replace");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const setAllRows = (action: ConflictRowDecision) => {
    const next = new Map<number, ConflictRowDecision>();
    for (const c of conflicts) next.set(c.opIndex, action);
    setDecisions(next);
  };

  const applyPolicyPreview = (policy: Exclude<OverwritePolicy, "ask">) => {
    setBulkPolicy(policy);
    const next = new Map<number, ConflictRowDecision>();
    for (const c of conflicts) {
      if (policy === "replace") {
        next.set(c.opIndex, "replace");
      } else if (policy === "skip") {
        next.set(c.opIndex, "skip");
      } else if (policy === "if-newer") {
        next.set(c.opIndex, c.sourceStat.mtimeMs > c.destStat.mtimeMs ? "replace" : "skip");
      } else {
        next.set(c.opIndex, c.comparisonStatus === "equal" ? "skip" : "replace");
      }
    }
    setDecisions(next);
  };

  const replaceCount = [...decisions.values()].filter((d) => d === "replace").length;
  const skipCount = decisions.size - replaceCount;

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-conflict-dialog-title"
        data-testid="folder-conflict-dialog"
        className="flex max-h-[82vh] w-full max-w-3xl flex-col rounded-lg border border-bc-border bg-bc-panel shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-bc-border px-4 py-3">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="text-amber-500" />
            <h3 id="folder-conflict-dialog-title" className="font-semibold text-sm">
              {tr("folder.conflict.title", { count: conflicts.length })}
            </h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label={tr("folder.conflict.close")}
            className="rounded p-1 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bc-border/60 bg-bc-bg/40 px-4 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-bc-text-muted">{tr("folder.conflict.quickPolicy")}</span>
            <button
              type="button"
              data-testid="conflict-policy-replace"
              onClick={() => applyPolicyPreview("replace")}
              className="rounded border border-bc-border px-2 py-0.5 hover:bg-bc-border/40"
            >
              {tr("folder.conflict.replaceAll")}
            </button>
            <button
              type="button"
              data-testid="conflict-policy-skip"
              onClick={() => applyPolicyPreview("skip")}
              className="rounded border border-bc-border px-2 py-0.5 hover:bg-bc-border/40"
            >
              {tr("folder.conflict.skipAll")}
            </button>
            <button
              type="button"
              data-testid="conflict-policy-if-newer"
              onClick={() => applyPolicyPreview("if-newer")}
              className="rounded border border-bc-border px-2 py-0.5 hover:bg-bc-border/40"
            >
              {tr("folder.conflict.ifNewer")}
            </button>
            <button
              type="button"
              data-testid="conflict-policy-if-different"
              onClick={() => applyPolicyPreview("if-different")}
              className="rounded border border-bc-border px-2 py-0.5 hover:bg-bc-border/40"
            >
              {tr("folder.conflict.ifDifferent")}
            </button>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-bc-text-muted">
            <input
              type="checkbox"
              checked={applyToAll}
              onChange={(e) => setApplyToAll(e.target.checked)}
              data-testid="conflict-apply-all"
            />
            {tr("folder.conflict.applyAll")}
          </label>
        </div>

        <div className="flex-1 overflow-auto">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 bg-bc-panel text-left text-bc-text-muted border-b border-bc-border">
              <tr>
                <th className="px-3 py-2 font-medium">{tr("folder.conflict.colFile")}</th>
                <th className="px-3 py-2 font-medium">{tr("folder.conflict.colSource")}</th>
                <th className="px-3 py-2 font-medium">{tr("folder.conflict.colDestination")}</th>
                <th className="px-3 py-2 font-medium">{tr("folder.conflict.colStatus")}</th>
                <th className="px-3 py-2 font-medium text-right">{tr("folder.conflict.colAction")}</th>
              </tr>
            </thead>
            <tbody>
              {conflicts.map((c) => {
                const name = basenameFsPath(c.to);
                const decision = decisions.get(c.opIndex) ?? "skip";
                return (
                  <tr
                    key={`${c.opIndex}:${c.to}`}
                    data-testid={`conflict-row-${name}`}
                    className="border-b border-bc-border/40 hover:bg-bc-text/[0.03]"
                  >
                    <td className="px-3 py-2 font-mono text-bc-text">
                      <div>{name}</div>
                      {c.isDestNewer && (
                        <span className="inline-block mt-0.5 rounded bg-amber-500/15 px-1 py-px text-[10px] text-amber-700 dark:text-amber-300">
                          {tr("folder.conflict.destNewer")}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono tabular-nums text-bc-text-muted">
                      <div>{formatBytes(c.sourceStat.size)}</div>
                      <div className="text-[10px]">{formatTimestamp(c.sourceStat.mtimeMs)}</div>
                    </td>
                    <td className="px-3 py-2 font-mono tabular-nums text-bc-text-muted">
                      <div>{formatBytes(c.destStat.size)}</div>
                      <div className="text-[10px]">{formatTimestamp(c.destStat.mtimeMs)}</div>
                    </td>
                    <td className="px-3 py-2 text-bc-text-muted">
                      {statusLabel(c.comparisonStatus)}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex rounded border border-bc-border overflow-hidden">
                        <button
                          type="button"
                          onClick={() => {
                            if (applyToAll) {
                              setAllRows("replace");
                              setBulkPolicy("replace");
                            } else {
                              setDecisions((prev) => new Map(prev).set(c.opIndex, "replace"));
                            }
                          }}
                          className={`px-2 py-0.5 text-[11px] ${
                            decision === "replace"
                              ? "bg-bc-blue text-white font-medium"
                              : "text-bc-text-muted hover:text-bc-text"
                          }`}
                        >
                          {tr("folder.conflict.replace")}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (applyToAll) {
                              setAllRows("skip");
                              setBulkPolicy("skip");
                            } else {
                              setDecisions((prev) => new Map(prev).set(c.opIndex, "skip"));
                            }
                          }}
                          className={`px-2 py-0.5 text-[11px] border-l border-bc-border ${
                            decision === "skip"
                              ? "bg-bc-border/70 text-bc-text font-medium"
                              : "text-bc-text-muted hover:text-bc-text"
                          }`}
                        >
                          {tr("folder.conflict.skip")}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between border-t border-bc-border px-4 py-3 text-xs">
          <span className="text-bc-text-muted">
            {tr("folder.conflict.summary", { replace: replaceCount, skip: skipCount })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
            >
              {tr("common.action.cancel")}
            </button>
            <button
              type="button"
              data-testid="conflict-confirm-button"
              onClick={() =>
                onResolve({
                  decisions,
                  ...(applyToAll ? { policyForAll: bulkPolicy } : {}),
                })
              }
              className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white"
            >
              {tr("folder.conflict.continue")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
