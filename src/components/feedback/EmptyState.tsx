import { useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, FileQuestion, FolderOpen, Loader2, Lock, SearchX } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useHelpStore } from "@/stores/helpStore";

export type EmptyStateKind =
  | "no-input"
  | "loading"
  | "no-results"
  | "all-equal"
  | "no-conflicts"
  | "empty-folder"
  | "unsupported"
  | "read-only"
  | "error";

export interface EmptyStateAction {
  label: string;
  onClick: () => void;
}

export interface EmptyStateProps {
  kind: EmptyStateKind;
  title: string;
  description?: string;
  primaryAction?: EmptyStateAction;
  secondaryAction?: EmptyStateAction;
  helpTopicId?: string;
  /** Technical detail, collapsed by default. */
  detail?: string;
  /** Heading level so the state fits the view's outline. Default 2. */
  headingLevel?: 2 | 3;
  children?: ReactNode;
}

const ICONS: Record<EmptyStateKind, typeof FileQuestion> = {
  "no-input": FolderOpen,
  loading: Loader2,
  "no-results": SearchX,
  "all-equal": CheckCircle2,
  "no-conflicts": CheckCircle2,
  "empty-folder": FolderOpen,
  unsupported: FileQuestion,
  "read-only": Lock,
  error: AlertTriangle,
};

const TONE: Partial<Record<EmptyStateKind, string>> = {
  "all-equal": "text-emerald-600 dark:text-emerald-400",
  "no-conflicts": "text-emerald-600 dark:text-emerald-400",
  error: "text-dv-diff",
};

/**
 * One component for every empty, loading, success and error state (#34). The icon
 * is decorative: the title and description carry the meaning. Keep it short:
 * a title, one or two sentences, and at most two actions.
 */
export function EmptyState({
  kind,
  title,
  description,
  primaryAction,
  secondaryAction,
  helpTopicId,
  detail,
  headingLevel = 2,
  children,
}: EmptyStateProps) {
  const tr = useT();
  const [showDetail, setShowDetail] = useState(false);
  const Icon = ICONS[kind];
  const Heading = `h${headingLevel}` as "h2" | "h3";
  const busy = kind === "loading";

  return (
    <div
      role={kind === "error" ? "alert" : "status"}
      aria-busy={busy || undefined}
      data-testid="empty-state"
      data-kind={kind}
      className="flex h-full min-h-[8rem] flex-col items-center justify-center gap-2 p-6 text-center"
    >
      <Icon aria-hidden="true" size={28} className={`${TONE[kind] ?? "text-dv-text-muted"} ${busy ? "animate-spin" : ""}`} />
      <Heading className="text-sm font-semibold">{title}</Heading>
      {description && <p className="max-w-md text-xs text-dv-text-muted">{description}</p>}
      {children}
      {(primaryAction || secondaryAction) && (
        <div className="mt-1 flex flex-wrap justify-center gap-2">
          {primaryAction && (
            <button
              type="button"
              data-testid="empty-primary"
              onClick={primaryAction.onClick}
              className="btn-primary rounded-md px-3 py-1.5 text-xs font-medium text-white"
            >
              {primaryAction.label}
            </button>
          )}
          {secondaryAction && (
            <button
              type="button"
              data-testid="empty-secondary"
              onClick={secondaryAction.onClick}
              className="rounded-md border border-dv-border px-3 py-1.5 text-xs font-medium hover:border-dv-blue/60"
            >
              {secondaryAction.label}
            </button>
          )}
        </div>
      )}
      {(helpTopicId || detail) && (
        <div className="flex flex-col items-center gap-1 text-xs">
          {helpTopicId && (
            <button
              type="button"
              data-testid="empty-help"
              onClick={() => useHelpStore.getState().openHelp(helpTopicId)}
              className="text-dv-blue underline"
            >
              {tr("empty.learnMore")}
            </button>
          )}
          {detail && (
            <>
              <button
                type="button"
                aria-expanded={showDetail}
                onClick={() => setShowDetail((v) => !v)}
                className="text-dv-text-muted underline"
              >
                {showDetail ? tr("empty.hideDetails") : tr("empty.showDetails")}
              </button>
              {showDetail && (
                <pre data-testid="empty-detail" className="max-w-md whitespace-pre-wrap rounded border border-dv-border bg-dv-bg p-2 text-start font-mono">
                  {detail}
                </pre>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
