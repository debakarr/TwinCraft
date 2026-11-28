import { spawn, execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, "../../..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "twincraft.mjs");
const BUNDLE_PATH = path.join(REPO_ROOT, "dist-cli", "index.mjs");

async function runProcess(args: string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  try {
    const res = await execFileAsync(process.execPath, [BIN_PATH, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("Built CLI process tests (dist-cli/index.mjs)", () => {
  let tmpDir: string;

  beforeAll(async () => {
    await fsp.access(BUNDLE_PATH);
  });

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-cli-proc-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("ships without React, Electron, Zustand, or lucide-react in dist-cli/index.mjs", async () => {
    const bundle = await fsp.readFile(BUNDLE_PATH, "utf8");
    expect(bundle).not.toContain("react/jsx-runtime");
    expect(bundle).not.toContain("lucide-react");
    expect(bundle).not.toContain("useAppStore");
    expect(bundle).not.toContain('from "electron"');
  });

  it("prints version and help documenting commands and exit codes", async () => {
    const ver = await runProcess(["--version"]);
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.trim()).toMatch(/^twincraft \d+\.\d+\.\d+/);

    const help = await runProcess(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Exit Codes:");
    expect(help.stdout).toContain("70");
    expect(help.stdout).toContain("compare");
    expect(help.stdout).toContain("snapshot verify");
  });

  it("spawns compare --json and emits clean parseable JSON with exit 0/1/2", async () => {
    const a = path.join(tmpDir, "a.txt");
    const b = path.join(tmpDir, "b.txt");
    await fsp.writeFile(a, "same\n");
    await fsp.writeFile(b, "diff\n");

    const resDiff = await runProcess(["compare", a, b, "--json"]);
    expect(resDiff.exitCode).toBe(1);
    const parsedDiff = JSON.parse(resDiff.stdout);
    expect(parsedDiff.cliVersion).toBe(1);
    expect(parsedDiff.ok).toBe(false);
    expect(parsedDiff.exitCode).toBe(1);

    await fsp.writeFile(b, "same\n");
    const resSame = await runProcess(["compare", a, b, "--json"]);
    expect(resSame.exitCode).toBe(0);
    expect(JSON.parse(resSame.stdout).ok).toBe(true);

    const resBad = await runProcess(["unknown-cmd", "--json"]);
    expect(resBad.exitCode).toBe(2);
    expect(JSON.parse(resBad.stdout).exitCode).toBe(2);
  });

  it("exits 4 on SIGINT and leaves no partial output or temp files", async () => {
    const srcDir = path.join(tmpDir, "large");
    await fsp.mkdir(srcDir);
    const chunk = Buffer.alloc(128 * 1024, 0x41);
    for (let i = 0; i < 300; i++) {
      await fsp.writeFile(path.join(srcDir, `f_${String(i).padStart(3, "0")}.bin`), chunk);
    }
    const snapOut = path.join(tmpDir, "aborted.twincraft-snap");

    const child = spawn(
      process.execPath,
      [BIN_PATH, "snapshot", "create", srcDir, "--output", snapOut, "--crc32", "--json", "--verbose"],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] }
    );

    let stdout = "";
    let killed = false;
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    // Send SIGINT as soon as active snapshot progress is observed on stderr.
    child.stderr.on("data", () => {
      if (!killed) {
        killed = true;
        child.kill("SIGINT");
      }
    });
    const fallbackTimer = setTimeout(() => {
      if (!killed) {
        killed = true;
        child.kill("SIGINT");
      }
    }, 3000);

    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("close", (code) => {
        clearTimeout(fallbackTimer);
        resolve(code);
      });
    });

    expect(exitCode).toBe(4);
    await expect(fsp.stat(snapOut)).rejects.toThrow();
    const leftovers = (await fsp.readdir(tmpDir)).filter((n) => n.startsWith(".twincraft-tmp-"));
    expect(leftovers).toEqual([]);
    if (stdout.trim()) {
      const env = JSON.parse(stdout);
      expect(env.exitCode).toBe(4);
    }
  });
});
