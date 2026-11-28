import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExitCode, runCli } from "../index";
import type { CliIoStreams, CliJsonEnvelope } from "../output";

function makeMemoryStreams() {
  let stdout = "";
  let stderr = "";
  const streams: CliIoStreams = {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    isStdoutTty: false,
    isStderrTty: false,
  };
  return {
    streams,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe("CLI recipe commands (validate and run)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-recipe-cli-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("validate exits 0 on valid recipes and 6 on invalid recipes", async () => {
    const validFile = path.join(tmpDir, "valid.json");
    await fsp.writeFile(
      validFile,
      JSON.stringify({
        version: 1,
        name: "ok-recipe",
        onError: "stop",
        steps: [{ id: "s1", action: "compare", left: "./left", right: "./right" }],
      })
    );
    const io1 = makeMemoryStreams();
    const code1 = await runCli(["validate", validFile, "--json"], { streams: io1.streams });
    expect(code1).toBe(ExitCode.OK);
    const env1 = JSON.parse(io1.getStdout()) as CliJsonEnvelope;
    expect(env1.ok).toBe(true);
    expect(env1.summary.steps).toBe(1);

    const invalidFile = path.join(tmpDir, "invalid.json");
    await fsp.writeFile(
      invalidFile,
      JSON.stringify({
        version: 1,
        name: "bad-recipe",
        onError: "stop",
        steps: [{ id: "s1", action: "shell", cmd: "echo hi" }],
      })
    );
    const io2 = makeMemoryStreams();
    const code2 = await runCli(["validate", invalidFile, "--json"], { streams: io2.streams });
    expect(code2).toBe(ExitCode.PARSE_ERROR);
  });

  it("runs compare -> filter -> copy -> report with --dry-run, --yes, --set, --list-steps, and JSONL stderr", async () => {
    const leftDir = path.join(tmpDir, "left");
    const rightDir = path.join(tmpDir, "right");
    await fsp.mkdir(leftDir, { recursive: true });
    await fsp.mkdir(rightDir, { recursive: true });
    await fsp.writeFile(path.join(leftDir, "doc.md"), "# New\n");
    await fsp.writeFile(path.join(leftDir, "same.md"), "same\n");
    await fsp.writeFile(path.join(rightDir, "same.md"), "same\n");

    const recipeFile = path.join(tmpDir, "pipeline.json");
    await fsp.writeFile(
      recipeFile,
      JSON.stringify({
        version: 1,
        name: "docs-sync",
        vars: { tag: "default" },
        defaults: { left: "./left", right: "./right" },
        onError: "stop",
        steps: [
          { id: "scan", action: "compare", content: "crc32", filters: { include: ["*.md"] } },
          { id: "changed", action: "filter", from: "scan", status: ["left-only", "different"] },
          {
            id: "copy",
            action: "copy",
            from: "changed",
            direction: "left-to-right",
            overwrite: "replace",
            confirmOverwrite: true,
          },
          {
            id: "report",
            action: "report",
            from: "changed",
            format: "html",
            output: "./reports/${vars.tag}-${run.date}.html",
          },
        ],
      })
    );

    // 1. --list-steps prints plan without running
    const ioList = makeMemoryStreams();
    const codeList = await runCli(["run", recipeFile, "--list-steps", "--json"], {
      streams: ioList.streams,
    });
    expect(codeList).toBe(ExitCode.OK);
    expect(JSON.parse(ioList.getStdout()).summary.listed).toBe(true);

    // 2. Live run without --yes fails with exit 2 (USAGE / confirmation required)
    const ioNoYes = makeMemoryStreams();
    const codeNoYes = await runCli(["run", recipeFile, "--json"], { streams: ioNoYes.streams });
    expect(codeNoYes).toBe(ExitCode.USAGE);

    // 3. --dry-run works without --yes, writes nothing, emits JSONL progress to stderr
    const ioDry = makeMemoryStreams();
    const codeDry = await runCli(
      ["run", recipeFile, "--dry-run", "--json", "--set", "tag=ci", "--set", "run.date=2026-05-01"],
      { streams: ioDry.streams }
    );
    expect(codeDry).toBe(ExitCode.OK);
    expect(ioDry.getStderr()).toContain('"event":"step"');
    await expect(fsp.access(path.join(rightDir, "doc.md"))).rejects.toThrow();
    await expect(fsp.access(path.join(tmpDir, "reports/ci-2026-05-01.html"))).rejects.toThrow();

    // 4. Live run with --yes writes copied file and interpolated HTML report
    const ioLive = makeMemoryStreams();
    const codeLive = await runCli(
      ["run", recipeFile, "--yes", "--json", "--set", "tag=ci", "--set", "run.date=2026-05-01"],
      { streams: ioLive.streams }
    );
    expect(codeLive).toBe(ExitCode.OK);
    expect(await fsp.readFile(path.join(rightDir, "doc.md"), "utf8")).toBe("# New\n");
    const htmlReport = await fsp.readFile(path.join(tmpDir, "reports/ci-2026-05-01.html"), "utf8");
    expect(htmlReport).toContain("doc.md");
  });

  it("blocks path traversal outside recipe directory unless allowOutsideRoot is true, and enforces run.lock", async () => {
    const subDir = path.join(tmpDir, "recipes");
    await fsp.mkdir(subDir, { recursive: true });
    await fsp.mkdir(path.join(subDir, "left"), { recursive: true });
    await fsp.mkdir(path.join(subDir, "right"), { recursive: true });

    const escapingRecipe = path.join(subDir, "escape.json");
    await fsp.writeFile(
      escapingRecipe,
      JSON.stringify({
        version: 1,
        name: "escape",
        defaults: { left: "./left", right: "./right" },
        onError: "stop",
        steps: [
          { id: "scan", action: "compare" },
          { id: "rep", action: "report", from: "scan", format: "txt", output: "../outside.txt" },
        ],
      })
    );
    const ioEsc = makeMemoryStreams();
    const codeEsc = await runCli(["run", escapingRecipe, "--json"], { streams: ioEsc.streams });
    expect(codeEsc).toBe(ExitCode.IO_ERROR);

    // Lock contention test: active .twincraft/run.lock refuses second run
    const lockDir = path.join(subDir, "left", ".twincraft");
    await fsp.mkdir(lockDir, { recursive: true });
    await fsp.writeFile(
      path.join(lockDir, "run.lock"),
      JSON.stringify({ runId: "other", pid: 99999, startedAt: Date.now(), expiresAt: Date.now() + 60_000 })
    );
    const normalRecipe = path.join(subDir, "locked.json");
    await fsp.writeFile(
      normalRecipe,
      JSON.stringify({
        version: 1,
        name: "locked",
        defaults: { left: "./left", right: "./right" },
        onError: "stop",
        steps: [{ id: "scan", action: "compare" }],
      })
    );
    const ioLock = makeMemoryStreams();
    const codeLock = await runCli(["run", normalRecipe, "--json"], { streams: ioLock.streams });
    expect(codeLock).toBe(ExitCode.IO_ERROR);
    expect(ioLock.getStdout()).toContain("ERR_RUN_LOCKED");
  });
});
