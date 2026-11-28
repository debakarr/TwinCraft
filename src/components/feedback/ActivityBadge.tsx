import { clsx } from "clsx";
import { Bell, Loader2 } from "lucide-react";
import { activityStore, tf } from "@/lib/feedback";
import { isMac } from "@/lib/platform";
import { useActiveJobs, useActivitySnapshot } from "./hooks";
import { useLocale } from "@/lib/i18n";

export interface ActivityBadgeProps {
  compact?: boolean;
  className?: string;
}

/**
 * Status-bar / top-bar Activity Center trigger badge (#35).
 * Shows unread count and running job indicator, and toggles the Activity Center panel.
 */
export function ActivityBadge({ compact = false, className }: ActivityBadgeProps) {
  useLocale(); // re-render translated text when the locale changes
  const { unread, panelOpen, history } = useActivitySnapshot();
  const activeJobs = useActiveJobs();
  const hasUnreadError = history.some(
    (e) => !e.read && (e.severity === "error" || e.severity === "critical")
  );
  const shortcut = isMac() ? "⌘⇧A" : "Ctrl+Shift+A";

  return (
    <button
      type="button"
      data-testid="activity-status-badge"
      aria-pressed={panelOpen}
      aria-label={
        unread > 0
          ? `${tf("feedback.panel.ariaLabel")} (${unread} unread)`
          : tf("feedback.panel.ariaLabel")
      }
      title={`Activity Center (${shortcut})`}
      onClick={() => activityStore.togglePanel()}
      className={clsx(
        "toolbar-btn inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium transition-colors",
        panelOpen
          ? "bg-bc-blue/15 text-bc-blue"
          : hasUnreadError
            ? "text-red-600 dark:text-red-400"
            : "text-bc-text-muted hover:text-bc-text",
        className
      )}
    >
      {activeJobs.length > 0 ? (
        <Loader2 size={13} className="animate-spin text-bc-blue" aria-hidden="true" />
      ) : (
        <Bell size={13} aria-hidden="true" />
      )}
      {!compact && <span>{tf("feedback.panel.title")}</span>}
      {unread > 0 && (
        <span
          aria-live="polite"
          data-testid="activity-badge-count"
          className={clsx(
            "rounded-full px-1.5 text-[10px] font-semibold tabular-nums",
            hasUnreadError
              ? "bg-red-500 text-white"
              : "bg-bc-blue text-white"
          )}
        >
          {unread}
        </span>
      )}
    </button>
  );
}
