import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(__dirname, "../../../scripts/check-legacy-names.mjs");
// Built from parts so this file does not contain the forbidden literals itself.
const OLD_TOKEN = ["bc", "-bg"].join("");
const OLD_BRIDGE = ["bc", "Desktop"].join("");
const OLD_NAME = ["Beyond", "Compare"].join(" ");

const dirs: string[] = [];
function tempRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-guard-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return dir;
}
function run(cwd: string, args: string[] = []): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8", stdio: "pipe" });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stderr?: string };
    return { code: err.status ?? 1, out: err.stderr ?? "" };
  }
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("check-legacy-names guard (#83)", () => {
  it("passes on a clean tree", () => {
    const dir = tempRepo({ "src/a.ts": 'export const x = "tc-bg";\n' });
    expect(run(dir).code).toBe(0);
  });

  it("fails on a legacy token and reports file:line", () => {
    const dir = tempRepo({ "src/a.tsx": `const c = "bg-${OLD_TOKEN.slice(3)}";\nconst d = "${OLD_TOKEN}";\n` });
    const r = run(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("src/a.tsx:2");
  });

  it("fails on the legacy desktop bridge name", () => {
    const dir = tempRepo({ "src/b.ts": `window.${OLD_BRIDGE};\n` });
    expect(run(dir).code).toBe(1);
  });

  it("does not flag lookalikes such as abc-123", () => {
    const dir = tempRepo({ "src/c.ts": 'parse("twincraft://session/abc-123");\n' });
    expect(run(dir).code).toBe(0);
  });

  it("fails on the legacy product name in any casing", () => {
    const dir = tempRepo({ "README.md": `A clone of ${OLD_NAME}.\n` });
    expect(run(dir).code).toBe(1);
  });

  it("--built fails when build output is missing", () => {
    const dir = tempRepo({ "src/a.ts": "export {};\n" });
    expect(run(dir, ["--built"]).code).toBe(1);
  });
});
