import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RULES, RULES_VERSION } from "@/lib/compare";
import { defaultFolderOptions } from "@/lib/folderOps";
import {
  CancelledError,
  JobExecutionError,
  WorkerCrashedError,
  collectTransferables,
  deserializeError,
  isCancelledError,
  isWorkerCrashedError,
  serializeError,
  type JobEvent,
  type JobRequest,
} from "../protocol";

describe("jobs protocol serialization", () => {
  it("JobRequest payloads survive structuredClone without class instances", () => {
    const leftBuf = new TextEncoder().encode("hello\nworld").buffer;
    const rightBuf = new TextEncoder().encode("hello\nthere").buffer;
    const req: JobRequest<"text-diff"> = {
      id: "job_1",
      kind: "text-diff",
      revision: 1,
      rulesVersion: RULES_VERSION,
      payload: {
        leftBuffer: leftBuf,
        rightBuffer: rightBuf,
        rules: DEFAULT_RULES,
        options: { formatId: "typescript", grammarId: "c-family" },
      },
    };

    const cloned = structuredClone(req);
    expect(cloned.id).toBe("job_1");
    expect(cloned.kind).toBe("text-diff");
    expect(cloned.revision).toBe(1);
    expect(cloned.rulesVersion).toBe(RULES_VERSION);
    expect(new Uint8Array(cloned.payload.leftBuffer!)).toEqual(new Uint8Array(leftBuf));
    expect(cloned.payload.rules).toEqual(DEFAULT_RULES);
  });

  it("JobEvent variants survive structuredClone", () => {
    const events: JobEvent[] = [
      { id: "job_1", type: "accepted" },
      { id: "job_1", type: "progress", done: 42, total: 100, phase: "comparing" },
      { id: "job_1", type: "partial", data: { rows: 10 } },
      { id: "job_1", type: "result", data: { ok: true }, elapsedMs: 12 },
      { id: "job_1", type: "error", error: serializeError(new Error("boom")) },
      { id: "job_1", type: "cancelled" },
    ];
    expect(structuredClone(events)).toEqual(events);
  });

  it("round-trips typed errors through serializeError / deserializeError", () => {
    const cancelled = deserializeError(serializeError(new CancelledError("job_9", "stopped")));
    expect(isCancelledError(cancelled)).toBe(true);
    expect(cancelled.message).toBe("stopped");

    const crashed = deserializeError(serializeError(new WorkerCrashedError("OOM")));
    expect(isWorkerCrashedError(crashed)).toBe(true);
    expect(crashed.message).toBe("OOM");

    const generic = deserializeError(serializeError(new TypeError("bad input")));
    expect(generic).toBeInstanceOf(JobExecutionError);
    expect(generic.name).toBe("TypeError");
    expect(generic.message).toBe("bad input");

    const nonError = serializeError("plain string error");
    expect(nonError).toEqual({ name: "Error", message: "plain string error" });
  });

  it("collectTransferables gathers unique non-empty ArrayBuffers", () => {
    const a = new Uint8Array([1, 2, 3]).buffer;
    const b = new Uint8Array([4, 5, 6]).buffer;
    const empty = new ArrayBuffer(0);

    const textReq: JobRequest<"text-diff"> = {
      id: "j1",
      kind: "text-diff",
      revision: 1,
      rulesVersion: RULES_VERSION,
      payload: { leftBuffer: a, rightBuffer: a, rules: DEFAULT_RULES },
    };
    expect(collectTransferables(textReq)).toEqual([a]);

    const folderReq: JobRequest<"folder-scan"> = {
      id: "j2",
      kind: "folder-scan",
      revision: 2,
      rulesVersion: RULES_VERSION,
      payload: {
        leftFiles: [
          { relPath: "a.txt", size: 3, lastModified: 1, buffer: a },
          { relPath: "empty.txt", size: 0, lastModified: 1, buffer: empty },
        ],
        rightFiles: [{ relPath: "a.txt", size: 3, lastModified: 1, buffer: b }],
        options: defaultFolderOptions,
      },
    };
    expect(collectTransferables(folderReq)).toEqual([a, b]);
  });

  it("keeps worker and pure executor free of DOM, Electron, React, and Zustand", () => {
    const files = [
      join(__dirname, "../../../workers/compare.worker.ts"),
      join(__dirname, "../executor.ts"),
      join(__dirname, "../../folderScanCore.ts"),
    ];
    const forbidden = [
      /\bwindow\b/,
      /\bdocument\b/,
      /\blocalStorage\b/,
      /from\s+["']react["']/,
      /from\s+["']zustand["']/,
      /from\s+["']electron["']/,
      /fileStore/,
    ];
    for (const file of files) {
      // Strip block/line comments before checking for forbidden runtime references.
      const src = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      for (const re of forbidden) {
        expect(src, `${file} matched forbidden pattern ${re}`).not.toMatch(re);
      }
    }
  });
});
