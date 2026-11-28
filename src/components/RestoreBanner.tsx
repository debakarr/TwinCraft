import { TriangleAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import { activityStore, tf } from "@/lib/feedback";
import { useLocale } from "@/lib/i18n";

export interface RestoreBannerProps {
  names: string[];
  sessionId?: string;
  onRepick?: () => void;
}

/**
 * Quick inline recovery banner for lost browser file handles (#35).
 * Also emits a deduplicated warning event with Re-pick recovery into the Activity Center.
 */
export function RestoreBanner({ names, sessionId, onRepick }: RestoreBannerProps) {
  useLocale(); // re-render translated text when the locale changes
  const joined = names.join(", ");
  const onRepickRef = useRef(onRepick);
  onRepickRef.current = onRepick;
  const hasRepick = Boolean(onRepick);

  useEffect(() => {
    if (names.length === 0) return;
    activityStore.push({
      severity: "warning",
      category: "session",
      titleKey: "feedback.session.handleLost",
      messageKey: "feedback.session.handleLostMessage",
      values: { count: names.length, names: joined },
      code: "ERR_HANDLE_LOST",
      sessionId,
      dedupeKey: `handle-lost:${sessionId ?? "global"}:${joined}`,
      toast: false,
      actions: [
        {
          id: "repick-lost-handle",
          labelKey: "feedback.action.rePick",
          kind: "primary",
          recoveryKind: "re-pick",
          ...(hasRepick ? { handler: () => onRepickRef.current?.() } : {}),
          dismissOnSuccess: true,
        },
      ],
    });
  }, [names.length, joined, sessionId, hasRepick]);

  if (names.length === 0) return null;
  return (
    <div
      role="status"
      data-testid="restore-banner"
      className="flex flex-wrap items-center gap-2 border-b border-amber-300/60 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-700/40 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <TriangleAlert size={14} className="shrink-0" aria-hidden="true" />
      <span className="flex-1">
        Couldn&apos;t restore <span className="font-mono font-medium">{joined}</span>{" "}
        from the previous session (browser storage was cleared or unavailable). Pick{" "}
        {names.length === 1 ? "it" : "them"} again with Browse above — nothing else needs
        reloading.
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        {onRepick && (
          <button
            type="button"
            data-testid="restore-banner-repick-btn"
            onClick={onRepick}
            className="rounded bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-700"
          >
            {tf("feedback.action.rePick")}
          </button>
        )}
        <button
          type="button"
          data-testid="restore-banner-activity-btn"
          onClick={() => activityStore.setPanelOpen(true)}
          className="rounded border border-amber-500/40 px-2 py-0.5 text-[11px] font-medium hover:bg-amber-200/50 dark:hover:bg-amber-900/50"
        >
          {tf("feedback.action.openActivity")}
        </button>
      </div>
    </div>
  );
}
