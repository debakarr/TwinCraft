import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { RestoreBanner } from "@/components/RestoreBanner";
import { ActivityBadge, ActivityCenter, ToastHost } from "@/components/feedback";
import { activityStore } from "@/lib/feedback";
import { perfBudget } from "@/test/perfBudget";

afterEach(() => {
  vi.useRealTimers();
  activityStore.reset();
});

describe("Feedback UI components (#35)", () => {
  it("renders ToastHost with severity ARIA roles, occurrence badge, and +N more overflow", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const pushAt = (
      severity: "info" | "warning" | "critical",
      text: string,
      dedupeKey?: string
    ) => {
      vi.advanceTimersByTime(1_000);
      return activityStore.push({
        severity,
        category: "system",
        titleKey: "feedback.raw",
        values: { text },
        dedupeKey,
        toast: true,
        actions: [{ id: "retry", labelKey: "feedback.action.retry", kind: "primary", recoveryKind: "retry" }],
      });
    };

    pushAt("info", "First notice");
    pushAt("warning", "Second warning");
    pushAt("critical", "Critical failure", "crit-key");
    pushAt("critical", "Critical failure", "crit-key");
    pushAt("info", "Fourth notice");

    const html = renderToStaticMarkup(<ToastHost />);
    expect(html).toContain('data-testid="toast-host"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('role="status"');
    expect(html).toContain("×2");
    expect(html).toContain("Show details");
    expect(html).toContain("Retry");
    expect(html).toContain("+1 more");
  });

  it("renders ActivityCenter empty state, active jobs, full failed items list, and detail actions", () => {
    const emptyHtml = renderToStaticMarkup(<ActivityCenter />);
    expect(emptyHtml).toContain("No activity yet. Comparisons, copies, saves, and errors will appear here.");

    // Add an active job + a sync error with 5 failed items (must show all 5, never truncate to 3)
    activityStore.push({
      severity: "info",
      category: "scan",
      titleKey: "feedback.job.running",
      values: { kind: "Folder scan" },
      progress: { value: 0.45, phase: "hashing", jobId: "job_9", cancellable: true },
      actions: [{ id: "cancel-job:job_9", labelKey: "feedback.action.cancel", kind: "secondary", handler: () => {} }],
    });

    const syncErrId = activityStore.push({
      severity: "error",
      category: "sync",
      titleKey: "feedback.sync.partialFailure",
      values: { count: 5 },
      code: "ERR_SYNC_PARTIAL",
      items: ["file1.txt: EACCES", "file2.txt: EACCES", "file3.txt: ENOSPC", "file4.txt: EIO", "file5.txt: EPERM"],
      detail: "Technical failure detail",
      actions: [
        { id: "retry", labelKey: "feedback.action.retry", kind: "primary", recoveryKind: "retry" },
      ],
    });
    activityStore.selectEvent(syncErrId);

    const html = renderToStaticMarkup(<ActivityCenter />);
    expect(html).toContain('data-testid="activity-active-jobs"');
    expect(html).toContain("45%");
    expect(html).toContain("Cancel");
    expect(html).toContain('role="list"');
    expect(html).toContain('data-testid="activity-detail-pane"');
    expect(html).toContain("ERR_SYNC_PARTIAL");
    expect(html).toContain("Failed items (5)");
    expect(html).toContain("file4.txt: EIO");
    expect(html).toContain("file5.txt: EPERM");
    expect(html).toContain("Copy details");
    expect(html).toContain("Copy diagnostics");
    expect(html).toContain("Technical details");
  });

  it("renders ActivityBadge with unread count and polite live region", () => {
    activityStore.push({
      severity: "error",
      category: "save",
      titleKey: "feedback.error.io.title",
      code: "ERR_FS_EIO",
    });
    const html = renderToStaticMarkup(<ActivityBadge />);
    expect(html).toContain('data-testid="activity-status-badge"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain(">1<");
  });

  it("renders ErrorBoundary with normalized code, collapsed details, and recovery buttons", () => {
    const boundary = new ErrorBoundary({
      children: <div>ok</div>,
      onReset: () => {},
      resetLabelKey: "feedback.action.goHome",
      showRetry: true,
      sessionId: "s_crash",
    });
    boundary.state = {
      error: new TypeError("Cannot read properties of undefined\n    at secretFn (/Users/alice/app.ts:12:3)"),
      attempt: 0,
    };

    const html = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(html).toContain("ERR_INTERNAL");
    expect(html).toContain("Go Home");
    expect(html).toContain("Retry");
    expect(html).toContain("Reload");
    expect(html).toContain("Reset session state");
    expect(html).toContain("Copy diagnostics");
    // Raw stack trace line must not appear
    expect(html).not.toContain("at secretFn");
    expect(html).not.toContain("/Users/alice");
  });

  it("renders RestoreBanner with Re-pick and Open Activity actions", () => {
    const html = renderToStaticMarkup(
      <RestoreBanner names={["left.txt", "right.txt"]} sessionId="s1" onRepick={() => {}} />
    );
    expect(html).toContain("left.txt, right.txt");
    expect(html).toContain("Re-pick");
    expect(html).toContain("Open Activity");
  });

  it("renders 200 events in ActivityCenter well under the 50 ms performance budget", () => {
    const baseTs = Date.now();
    for (let i = 0; i < 200; i++) {
      activityStore.push({
        severity: i % 5 === 0 ? "error" : i % 3 === 0 ? "warning" : "info",
        category: i % 2 === 0 ? "comparison" : "sync",
        titleKey: "feedback.raw",
        values: { text: `Event #${i}` },
        code: `CODE_${i}`,
        timestamp: baseTs - i * 1000,
      });
    }
    expect(activityStore.events).toHaveLength(200);

    // Warm up JIT once, then measure median of 5 renders
    renderToStaticMarkup(<ActivityCenter />);
    const samples: number[] = [];
    for (let run = 0; run < 5; run++) {
      const start = performance.now();
      const html = renderToStaticMarkup(<ActivityCenter />);
      const elapsed = performance.now() - start;
      expect(html).toContain("Event #0");
      expect(html).toContain("Event #199");
      samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];
    console.log(`[bench:activity-200-events] median=${medianMs.toFixed(2)}ms samples=${samples.map((s) => s.toFixed(2)).join(",")}`);
    expect(medianMs).toBeLessThan(perfBudget(50));
  });
});
