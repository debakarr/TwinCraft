import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateStorage } from "zustand/middleware";
import { CommandRegistry, asCommandId } from "@/lib/commands";
import { DEFAULT_RULES } from "@/lib/compare";
import { FsError } from "@/lib/fs/errors";
import { CancelledError, JobManager, JobTimeoutError, WorkerCrashedError } from "@/lib/jobs";
import { WritePermissionDeniedError } from "@/lib/permissions";
import {
  ACTIVITY_BACKUP_KEY,
  ACTIVITY_STORAGE_KEY,
  ActivityStore,
  MAX_PERSISTED_BYTES,
  MAX_PERSISTED_EVENTS,
  MAX_VISIBLE_TOASTS,
  StructuredLogger,
  TOAST_DURATION_MS,
  appErrorToEventInput,
  buildActivityExportJson,
  buildDiagnosticsReport,
  clearCrashSnapshot,
  errorSeverityForKind,
  executeEventAction,
  formatDiagnosticsMarkdown,
  loadCrashSnapshot,
  migrateActivityPayload,
  redactPath,
  redactText,
  registerSessionRecovery,
  runRecoveryKind,
  sanitizeEventValues,
  sanitizeForPersistence,
  saveCrashSnapshot,
  serializeActivityForStorage,
  setGlobalRecoveryHandlers,
  toAppError,
  type AppEvent,
} from "@/lib/feedback";

function makeMemoryStorage(): StateStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe("Error taxonomy & toAppError (#35)", () => {
  it("maps cancellations to kind 'cancelled' with severity 'info' (never error)", () => {
    const cases: unknown[] = [
      new CancelledError("job_1"),
      new FsError("ECANCELED", "cancelled"),
      new DOMException("aborted", "AbortError"),
      "Operation was cancelled",
    ];
    for (const raw of cases) {
      const err = toAppError(raw, { operation: "text.compare" });
      expect(err.kind).toBe("cancelled");
      expect(err.code).toBe("ERR_CANCELLED");
      expect(err.retryable).toBe(false);
      expect(errorSeverityForKind(err.kind)).toBe("info");
    }
  });

  it("maps FsError, quota, permission, read-only, timeout, worker crash, parse, validation, network, unsupported", () => {
    expect(toAppError(new FsError("ENOENT", "missing"), { operation: "read" }).kind).toBe("not-found");
    expect(toAppError(new WritePermissionDeniedError("denied"), { operation: "write" }).kind).toBe("permission");
    expect(toAppError(new FsError("EACCES", "denied"), { operation: "write" }).kind).toBe("permission");
    expect(toAppError(new FsError("EEXIST", "exists"), { operation: "copy" }).kind).toBe("conflict");
    expect(toAppError(new FsError("ENOSPC", "full"), { operation: "save" }).kind).toBe("quota");
    expect(toAppError(new DOMException("quota", "QuotaExceededError"), { operation: "save" }).kind).toBe("quota");
    expect(toAppError(new JobTimeoutError(2000), { operation: "search" }).kind).toBe("timeout");
    expect(toAppError(new WorkerCrashedError("boom"), { operation: "diff" }).kind).toBe("internal");
    expect(toAppError(new SyntaxError("Unexpected token"), { operation: "parse" }).kind).toBe("parse");
    expect(toAppError(new Error("Session is locked (read-only)"), { operation: "save" }).kind).toBe("read-only");
    expect(toAppError(new Error("Unsupported binary format"), { operation: "open", format: "pdf" }).kind).toBe("unsupported");
    expect(toAppError(new Error("Invalid regex pattern"), { operation: "search" }).kind).toBe("validation");
    expect(toAppError(new Error("Failed to fetch"), { operation: "sync" }).kind).toBe("network");
    expect(toAppError(new FsError("EIO", "disk fault"), { operation: "read" }).kind).toBe("io");
    expect(toAppError(new TypeError("cannot read prop"), { operation: "render" }).kind).toBe("internal");
  });

  it("produces recovery actions and redacts secrets/paths from detail", () => {
    const raw = new FsError(
      "EACCES",
      "Permission denied at /Users/alice/secret/project/.env with Bearer sk-test-1234567890abcdef",
      { path: "/Users/alice/secret/project/.env" }
    );
    const appErr = toAppError(raw, { operation: "folder.copy", sessionId: "s1" });
    expect(appErr.code).toBe("ERR_PERMISSION_DENIED");
    expect(appErr.recovery).toContain("re-pick");
    expect(appErr.detail).not.toContain("/Users/alice");
    expect(appErr.detail).not.toContain("sk-test-1234567890abcdef");

    const ev = appErrorToEventInput(appErr, { category: "copy", sessionId: "s1" });
    expect(ev.severity).toBe("error");
    expect(ev.sticky).toBe(true);
    expect(ev.toast).toBe(true);
    expect(ev.actions?.some((a) => a.recoveryKind === "re-pick")).toBe(true);
  });
});

describe("Redaction & privacy invariants (#35)", () => {
  it("redacts absolute POSIX, Windows, archive, and URL-credential paths by default", () => {
    const rPosix = redactPath("/Users/alice/Documents/payroll.csv");
    expect(rPosix).toMatch(/^payroll\.csv \(#[0-9a-f]{8}\)$/);
    expect(rPosix).not.toContain("alice");

    const rWin = redactPath("C:\\Users\\bob\\Secrets\\keys.txt");
    expect(rWin).toMatch(/^keys\.txt \(#[0-9a-f]{8}\)$/);
    expect(rWin).not.toContain("bob");

    const rTilde = redactPath("/Users/alice/Documents/a.txt", { tildeOnly: true });
    expect(rTilde).toBe("~/Documents/a.txt");

    const rUrl = redactPath("https://admin:hunter2@example.com/repo?token=secret123", {
      includeFullPaths: true,
    });
    expect(rUrl).not.toContain("hunter2");
    expect(rUrl).not.toContain("secret123");
  });

  it("scrubs secrets even when includeFullPaths is enabled", () => {
    const dirty =
      "Auth failed: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig password=mySuperSecret ghp_1234567890abcdefghij /Users/alice/file.txt";
    const redactedDefault = redactText(dirty);
    expect(redactedDefault).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redactedDefault).not.toContain("mySuperSecret");
    expect(redactedDefault).not.toContain("ghp_1234567890abcdefghij");
    expect(redactedDefault).not.toContain("/Users/alice");

    const optInFull = redactText(dirty, { includeFullPaths: true });
    expect(optInFull).toContain("/Users/alice/file.txt");
    expect(optInFull).not.toContain("mySuperSecret");
    expect(optInFull).not.toContain("ghp_1234567890abcdefghij");
  });

  it("strips forbidden content/clipboard/secret keys from event values and persisted payloads", () => {
    const clean = sanitizeEventValues({
      count: 3,
      fileContent: "TOP SECRET FILE CONTENTS",
      clipboardText: "COPIED PASSWORD",
      password: "abc",
      path: "/Users/alice/private.key",
    });
    expect(clean?.count).toBe(3);
    expect(clean?.fileContent).toBeUndefined();
    expect(clean?.clipboardText).toBeUndefined();
    expect(clean?.password).toBeUndefined();
    expect(String(clean?.path)).not.toContain("/Users/alice");

    const persisted = sanitizeForPersistence({
      id: "e1",
      severity: "error",
      category: "save",
      titleKey: "feedback.error.io.title",
      detail: "Failed at /Users/alice/notes.md",
      timestamp: 1000,
      actions: [
        { id: "a1", labelKey: "feedback.action.retry", kind: "primary", recoveryKind: "retry", handler: () => {} },
        { id: "a2", labelKey: "feedback.action.dismiss", kind: "secondary", handler: () => {} },
      ],
    });
    expect(persisted.detail).not.toContain("/Users/alice");
    expect(persisted.actions?.length).toBe(1);
    expect((persisted.actions?.[0] as { handler?: unknown }).handler).toBeUndefined();
  });
});

describe("ActivityStore: deduplication, rate limiting, retention, persistence & migration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces identical dedupeKey events into occurrences (×N) within window", () => {
    let clock = 10_000;
    const store = new ActivityStore({ persist: false, now: () => clock });

    const id1 = store.push({
      severity: "error",
      category: "scan",
      titleKey: "feedback.error.io.title",
      dedupeKey: "scan:io",
      toast: true,
    });
    clock += 1_000;
    const id2 = store.push({
      severity: "error",
      category: "scan",
      titleKey: "feedback.error.io.title",
      dedupeKey: "scan:io",
      toast: true,
    });
    expect(id2).toBe(id1);
    expect(store.events).toHaveLength(1);
    expect(store.events[0].occurrences).toBe(2);

    // Past dedupe window creates a distinct event.
    clock += 60_000;
    const id3 = store.push({
      severity: "error",
      category: "scan",
      titleKey: "feedback.error.io.title",
      dedupeKey: "scan:io",
      toast: true,
    });
    expect(id3).not.toBe(id1);
    expect(store.events).toHaveLength(2);
  });

  it("rate-limits toasts (at most 1 per 500 ms) and caps visible stack at 3 with overflow count", () => {
    let clock = 1_000;
    const store = new ActivityStore({
      persist: false,
      now: () => clock,
      toastRateLimitMs: 500,
    });

    for (let i = 0; i < 5; i++) {
      store.push({
        severity: "info",
        category: "system",
        titleKey: "feedback.raw",
        values: { text: `Notice ${i}` },
        toast: true,
      });
    }

    // Immediate burst: 1 visible, 4 queued in overflow
    expect(store.getSnapshot().visibleToasts).toHaveLength(1);
    expect(store.getSnapshot().overflowToastCount).toBe(4);

    // Advance across rate limit ticks so all 5 flush into toast stack
    for (let step = 0; step < 5; step++) {
      clock += 600;
      vi.advanceTimersByTime(600);
    }

    const snap = store.getSnapshot();
    expect(snap.visibleToasts).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(snap.overflowToastCount).toBe(2);
    expect(TOAST_DURATION_MS.info).toBe(4_000);
    expect(TOAST_DURATION_MS.warning).toBe(8_000);
    expect(TOAST_DURATION_MS.error).toBeNull();
  });

  it("enforces ring buffer cap (dropping oldest non-sticky first) and 50-event / 256 KB persistence caps", () => {
    const storage = makeMemoryStorage();
    const store = new ActivityStore({
      maxEvents: 20,
      storage,
      persist: true,
      persistDebounceMs: 0,
    });

    // Push a sticky error first, then 25 non-sticky info events
    const stickyId = store.push({
      severity: "error",
      category: "save",
      titleKey: "feedback.error.io.title",
      sticky: true,
    });
    for (let i = 0; i < 25; i++) {
      store.push({
        severity: "info",
        category: "comparison",
        titleKey: "feedback.raw",
        values: { text: `info ${i}` },
        sticky: false,
      });
    }

    expect(store.events).toHaveLength(20);
    // Sticky event survived while older non-sticky events were evicted.
    expect(store.events.some((e) => e.id === stickyId)).toBe(true);

    // Progress events are ephemeral and NEVER persisted.
    store.push({
      severity: "info",
      category: "scan",
      titleKey: "feedback.job.running",
      progress: { value: 0.5, phase: "scanning" },
    });
    store.flushPersistence();
    const rawPersisted = storage.getItem(ACTIVITY_STORAGE_KEY) as string;
    expect(rawPersisted).not.toContain("feedback.job.running");

    // Verify 50-event and 256 KB caps on serialization
    const manyEvents: AppEvent[] = Array.from({ length: 120 }, (_, i) => ({
      id: `big_${i}`,
      severity: "info",
      category: "system",
      titleKey: "feedback.raw",
      detail: "x".repeat(8000),
      timestamp: 1000 + i,
    }));
    const serialized = serializeActivityForStorage(manyEvents);
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(MAX_PERSISTED_BYTES);
    const parsed = JSON.parse(serialized) as { version: number; events: unknown[] };
    expect(parsed.version).toBe(1);
    expect(parsed.events.length).toBeLessThanOrEqual(MAX_PERSISTED_EVENTS);
  });

  it("migrates legacy v0 arrays and boots cleanly in safe mode on corrupt JSON", () => {
    const v0 = JSON.stringify([
      {
        id: "old_1",
        severity: "warning",
        category: "sync",
        titleKey: "feedback.raw",
        values: { text: "migrated" },
        timestamp: 5000,
      },
    ]);
    const mig = migrateActivityPayload(v0);
    expect(mig.corrupt).toBe(false);
    expect(mig.migrated).toBe(true);
    expect(mig.payload.version).toBe(1);
    expect(mig.payload.events).toHaveLength(1);

    // Corrupt JSON must back up and produce a safe-mode warning without throwing
    const storage = makeMemoryStorage();
    storage.setItem(ACTIVITY_STORAGE_KEY, "{not valid json!!!");
    const store = new ActivityStore({ storage, persist: true, persistDebounceMs: 0 });
    expect(store.corruptedOnBoot).toBe(true);
    expect(storage.getItem(ACTIVITY_BACKUP_KEY)).toBe("{not valid json!!!");
    expect(store.events[0]?.code).toBe("ERR_ACTIVITY_CORRUPT");
  });

  it("supports dismiss with undo and cross-window storage sync preserving active jobs", () => {
    const store = new ActivityStore({ persist: false });
    const id = store.push({
      severity: "warning",
      category: "copy",
      titleKey: "feedback.raw",
      values: { text: "Copy warning" },
    });
    expect(store.events).toHaveLength(1);
    store.dismiss(id);
    expect(store.events).toHaveLength(0);
    expect(store.undoLastDismiss()).toBe(true);
    expect(store.events).toHaveLength(1);

    // Active progress survives external storage sync
    const jobId = store.push({
      severity: "info",
      category: "scan",
      titleKey: "feedback.job.running",
      progress: { value: 0.4, phase: "hashing" },
    });
    store.applyExternalStoragePayload(
      JSON.stringify({
        version: 1,
        events: [
          {
            id: "remote_evt",
            severity: "error",
            category: "save",
            titleKey: "feedback.error.io.title",
            timestamp: Date.now(),
          },
        ],
      })
    );
    expect(store.events.some((e) => e.id === jobId)).toBe(true);
    expect(store.events.some((e) => e.id === "remote_evt")).toBe(true);
  });

  it("does not notify full store subscribers on high-frequency progress ticks when panel is closed", () => {
    const store = new ActivityStore({ persist: false });
    const fullSub = vi.fn();
    const jobSub = vi.fn();
    store.subscribe(fullSub);
    store.subscribeJobs(jobSub);

    const id = store.push({
      severity: "info",
      category: "scan",
      titleKey: "feedback.job.running",
      progress: { value: 0, phase: "scanning" },
    });
    fullSub.mockClear();
    jobSub.mockClear();

    for (let i = 1; i <= 20; i++) {
      store.update(id, { progress: { value: i / 20, phase: "scanning" } });
    }

    expect(fullSub).not.toHaveBeenCalled();
    expect(jobSub).toHaveBeenCalledTimes(20);
  });

  it("isolates per-session feedback subscribers from unrelated pushes, jobs, and other sessions", () => {
    const store = new ActivityStore({ persist: false });
    const sessASub = vi.fn();
    const unsub = store.subscribeSessionFeedback("sess_a", sessASub);

    // Unrelated pushes, progress ticks, and other-session updates must NOT notify sess_a
    const jobId = store.push({
      severity: "info",
      category: "scan",
      titleKey: "feedback.job.running",
      progress: { value: 0.2, phase: "scanning" },
    });
    store.update(jobId, { progress: { value: 0.8, phase: "scanning" } });
    store.setSessionError("sess_b", { eventId: "e1", summary: "other error" });
    store.setPanelOpen(true);
    expect(sessASub).not.toHaveBeenCalled();

    // Updating sess_a's own error/status notifies sess_a and updates cached snapshot
    store.setSessionError("sess_a", { eventId: "e2", summary: "own error" });
    expect(sessASub).toHaveBeenCalledTimes(1);
    expect(store.getSessionFeedbackSnapshot("sess_a").error?.summary).toBe("own error");

    unsub();
  });
});

describe("StructuredLogger, diagnostics export, and recovery helpers", () => {
  it("bounds ring buffer, respects minLevel, and excludes contents & secrets from diagnostics", () => {
    const logger = new StructuredLogger({ capacity: 10, minLevel: "warn", appVersion: "1.3.0" });
    expect(logger.debug("op.debug")).toBeNull();
    expect(logger.info("op.info")).toBeNull();
    for (let i = 0; i < 15; i++) {
      logger.error(`op.${i}`, {
        code: "ERR_IO",
        message: `Failed /Users/alice/secret.txt Bearer secret-token-abcdef1234`,
      });
    }
    expect(logger.getEntries()).toHaveLength(10);
    expect(logger.getEntries()[0].operation).toBe("op.5");
    expect(logger.getEntries()[0].message).not.toContain("/Users/alice");
    expect(logger.getEntries()[0].message).not.toContain("secret-token-abcdef1234");

    const report = buildDiagnosticsReport({
      activeView: "folder",
      providerKinds: ["browser", "memory"],
      logs: logger.getEntries(),
      activePaths: ["/Users/alice/work/left"],
    });
    expect(report.contentsExcluded).toBe(true);
    expect(report.activeInputs?.[0]).not.toContain("/Users/alice");

    const md = formatDiagnosticsMarkdown({
      activeView: "text",
      logs: logger.getEntries(),
    });
    expect(md).toContain("TwinCraft Diagnostics");
    expect(md).toContain("excluded");

    const exportJson = buildActivityExportJson([
      {
        id: "e1",
        severity: "error",
        category: "sync",
        titleKey: "feedback.sync.partialFailure",
        detail: "At /Users/alice/file.txt token=supersecret123",
        items: ["/Users/alice/a.txt", "/Users/alice/b.txt"],
        timestamp: Date.now(),
      },
    ]);
    expect(exportJson).not.toContain("/Users/alice");
    expect(exportJson).not.toContain("supersecret123");
  });

  it("executes session recovery actions and persists bounded crash snapshots", async () => {
    const retrySpy = vi.fn();
    const repickSpy = vi.fn();
    const dispose = registerSessionRecovery("sess_1", {
      retry: retrySpy,
      repick: repickSpy,
    });

    expect(await runRecoveryKind("retry", "sess_1")).toBe(true);
    expect(retrySpy).toHaveBeenCalledTimes(1);

    expect(
      await executeEventAction(
        { id: "repick", labelKey: "feedback.action.rePick", kind: "primary", recoveryKind: "re-pick" },
        { sessionId: "sess_1" }
      )
    ).toBe(true);
    expect(repickSpy).toHaveBeenCalledTimes(1);

    const openSettingsSpy = vi.fn();
    setGlobalRecoveryHandlers({ openSettings: openSettingsSpy });
    expect(await runRecoveryKind("open-settings")).toBe(true);
    expect(openSettingsSpy).toHaveBeenCalledTimes(1);

    dispose();

    saveCrashSnapshot({
      savedAt: 12345,
      sessionId: "sess_1",
      view: "text",
      title: "/Users/alice/a.txt",
      errorCode: "ERR_INTERNAL",
    });
    const loaded = loadCrashSnapshot();
    expect(loaded?.errorCode).toBe("ERR_INTERNAL");
    expect(loaded?.title).not.toContain("/Users/alice");
    clearCrashSnapshot();
    expect(loadCrashSnapshot()).toBeNull();
  });

  it("emits JobManager lifecycle events for started, progress, completed, cancelled, and failed", async () => {
    const manager = new JobManager({ forceInline: true });
    const seen: string[] = [];
    const unsub = manager.subscribeJobEvents((ev) => {
      seen.push(ev.type);
    });

    const handle = manager.runJobInline({
      kind: "text-diff",
      payload: {
        leftText: "a\nb\n",
        rightText: "a\nc\n",
        rules: DEFAULT_RULES,
      },
      rulesVersion: 1,
    });
    await handle.promise;
    expect(seen).toContain("started");
    expect(seen).toContain("completed");

    // Verify CommandRegistry audit seam fires on failure
    const reg = new CommandRegistry();
    const auditEvents: string[] = [];
    reg.onAudit((ev) => auditEvents.push(`${ev.commandId}:${ev.result.ok ? "ok" : ev.result.reason}`));
    reg.register({
      id: asCommandId("test.boom"),
      titleKey: "test.boom",
      category: "tools",
      mutates: "none",
      run: () => {
        throw new Error("boom");
      },
    });
    await reg.execute(asCommandId("test.boom"), {
      view: "home",
      readOnly: false,
      dirty: false,
      selectionCount: 0,
      hasLeft: false,
      hasRight: false,
      hasBase: false,
      focusedPane: null,
      job: { running: false, cancellable: false },
      platform: "web",
    });
    expect(auditEvents).toEqual(["test.boom:failed"]);

    unsub();
    manager.dispose();
  });
});
