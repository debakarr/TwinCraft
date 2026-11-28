import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../index";
import type { CliIoStreams } from "../output";
import { INTEGRATION_TARGETS, renderIntegration } from "../commands/integrate";

function memory() {
  let stdout = "";
  const streams: CliIoStreams = {
    stdout: (s) => void (stdout += s),
    stderr: () => {},
    isStdoutTty: false,
    isStderrTty: false,
  };
  return { streams, out: () => stdout };
}

describe("twincraft integrate", () => {
  it("renders every target and prints it to stdout", async () => {
    for (const t of INTEGRATION_TARGETS) {
      const m = memory();
      expect(await runCli(["integrate", t], { streams: m.streams })).toBe(0);
      expect(m.out()).toContain("twincraft");
    }
  });

  it("git config uses the headless commands and trusts the exit code", () => {
    const [f] = renderIntegration("git", "/opt/tw cli/twincraft");
    expect(f.content).toContain("trustExitCode = true");
    expect(f.content).toContain(`'/opt/tw cli/twincraft' merge "$LOCAL" "$BASE" "$REMOTE" --output "$MERGED"`);
    expect(f.content).toContain(`report "$LOCAL" "$REMOTE" --format txt`);
  });

  it("shell-quotes a hostile --bin so it cannot inject commands", () => {
    const files = renderIntegration("nautilus", "x'; rm -rf ~; '");
    expect(files.every((f) => f.executable)).toBe(true);
    const compare = files[1].content;
    expect(compare).not.toMatch(/exec x'; rm/);
    expect(compare).toContain(`'x'\\''; rm -rf ~; '\\'''`);
  });

  it("escapes XML and desktop-entry specials", () => {
    expect(renderIntegration("thunar", "a&b<c")[0].content).toContain("a&amp;b&lt;c %F");
    expect(renderIntegration("dolphin", "a%b")[0].content).toContain("Exec=a%%b %F");
  });

  it("rejects an unknown target and control characters in --bin", async () => {
    const m = memory();
    expect(await runCli(["integrate", "windows"], { streams: m.streams })).toBe(2);
    expect(await runCli(["integrate", "git", "--bin", "a\nb"], { streams: m.streams })).toBe(2);
  });
});

describe("VS Code extension", () => {
  function load() {
    const handlers = new Map<string, (...a: unknown[]) => void>();
    const spawn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    const info = vi.fn();
    const vscode = {
      commands: { registerCommand: (id: string, fn: (...a: unknown[]) => void) => (handlers.set(id, fn), { dispose() {} }) },
      window: { showInformationMessage: info, showErrorMessage: vi.fn(), setStatusBarMessage: vi.fn() },
      workspace: { getConfiguration: () => ({ get: () => "tw" }) },
    };
    const require = createRequire(import.meta.url);
    const file = path.resolve(__dirname, "../../../extensions/vscode/extension.js");
    // Inject stubs for `vscode` and `node:child_process` without touching the real modules.
    const Module = require("node:module");
    const origLoad = Module._load;
    Module._load = (req: string, ...rest: unknown[]) =>
      req === "vscode" ? vscode : req === "node:child_process" ? { spawn } : origLoad(req, ...rest);
    delete require.cache[file];
    try {
      require(file).activate({ subscriptions: [] });
    } finally {
      Module._load = origLoad;
    }
    return { handlers, spawn, info };
  }

  it("compares the selected item with another, passing paths as arguments", () => {
    const { handlers, spawn } = load();
    handlers.get("twincraft.selectForCompare")!({ fsPath: "/a b" });
    handlers.get("twincraft.compareWithSelected")!({ fsPath: "/c; rm -rf /" });
    expect(spawn).toHaveBeenCalledWith("tw", ["/a b", "/c; rm -rf /"], expect.objectContaining({ detached: true }));
  });

  it("asks for a selection first and needs exactly two for the pair command", () => {
    const { handlers, spawn, info } = load();
    handlers.get("twincraft.compareWithSelected")!({ fsPath: "/x" });
    handlers.get("twincraft.compareSelected")!(undefined, [{ fsPath: "/only" }]);
    expect(spawn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(2);
    handlers.get("twincraft.compareSelected")!(undefined, [{ fsPath: "/1" }, { fsPath: "/2" }]);
    expect(spawn).toHaveBeenCalledWith("tw", ["/1", "/2"], expect.anything());
  });
});
