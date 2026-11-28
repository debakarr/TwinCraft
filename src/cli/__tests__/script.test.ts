import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../index";
import type { CliIoStreams } from "../output";
import { parseScript } from "../commands/script";

describe("parseScript", () => {
  const env = { HOME_DIR: "/home/me" } as NodeJS.ProcessEnv;

  it("skips comments and blanks, strips a leading binary name", () => {
    const lines = parseScript("# hi\n\ntwincraft compare a b\n  # x\nreport a b\n", [], env);
    expect(lines).toEqual([
      { line: 3, argv: ["compare", "a", "b"] },
      { line: 5, argv: ["report", "a", "b"] },
    ]);
  });

  it("joins continuation lines and reports the first physical line", () => {
    const lines = parseScript("compare a b &\n  --json &\n  --quiet\nreport x y", [], env);
    expect(lines[0]).toEqual({ line: 1, argv: ["compare", "a", "b", "--json", "--quiet"] });
    expect(lines[1].line).toBe(4);
  });

  it("keeps quoted words together and treats backslashes literally", () => {
    const [l] = parseScript('compare "C:\\my dir\\a" \'b c\'', [], env);
    expect(l.argv).toEqual(["compare", "C:\\my dir\\a", "b c"]);
  });

  it("expands parameters (spaces stay one argument), %% and environment variables", () => {
    const [l] = parseScript("compare %1 ${HOME_DIR}/x 100%%", ["a b"], env);
    expect(l.argv).toEqual(["compare", "a b", "/home/me/x", "100%"]);
  });

  it("rejects a missing parameter, unset variable, open quote and dangling continuation", () => {
    expect(() => parseScript("compare %2", ["a"], env)).toThrow(/%2/);
    expect(() => parseScript("compare ${NOPE_X}", [], env)).toThrow(/NOPE_X/);
    expect(() => parseScript('compare "a', [], env)).toThrow(/quote/);
    expect(() => parseScript("compare a &", [], env)).toThrow(/continuation/);
  });
});

function memoryStreams() {
  let stdout = "";
  let stderr = "";
  const streams: CliIoStreams = {
    stdout: (s) => void (stdout += s),
    stderr: (s) => void (stderr += s),
    isStdoutTty: false,
    isStderrTty: false,
  };
  return { streams, out: () => stdout, err: () => stderr };
}

describe("twincraft script", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tc-script-"));
    await fsp.writeFile(path.join(dir, "a.txt"), "one\n");
    await fsp.writeFile(path.join(dir, "same.txt"), "one\n");
    await fsp.writeFile(path.join(dir, "b.txt"), "two\n");
  });
  afterEach(() => fsp.rm(dir, { recursive: true, force: true }));

  async function run(script: string, extra: string[] = []) {
    const file = path.join(dir, "s.txt");
    await fsp.writeFile(file, script);
    const m = memoryStreams();
    const code = await runCli(["script", file, ...extra], { streams: m.streams });
    return { code, ...m };
  }

  it("runs every command and exits with the highest code (differences = 1)", async () => {
    const r = await run(`compare "%1/a.txt" "%1/same.txt" --quiet\ncompare "%1/a.txt" "%1/b.txt" --quiet\n`, [dir]);
    expect(r.code).toBe(1);
  });

  it("exits 0 when all commands succeed", async () => {
    const r = await run(`compare "%1/a.txt" "%1/same.txt" --quiet\n`, [dir]);
    expect(r.code).toBe(0);
  });

  it("continues past a failing command by default and stops with --stop-on-error", async () => {
    const script = `bogus-command\ncompare "%1/a.txt" "%1/b.txt" --json\n`;
    const all = await run(script, [dir]);
    expect(all.code).toBe(2);
    expect(all.out()).toContain('"command": "compare"');

    const stopped = await run(script, [dir, "--stop-on-error"]);
    expect(stopped.code).toBe(2);
    expect(stopped.out()).not.toContain('"command": "compare"');
  });

  it("supports the @file shorthand", async () => {
    const file = path.join(dir, "s2.txt");
    await fsp.writeFile(file, `compare "%1/a.txt" "%1/same.txt" --quiet\n`);
    const m = memoryStreams();
    expect(await runCli([`@${file}`, dir], { streams: m.streams })).toBe(0);
  });

  it("maps a missing script to IO_ERROR (5) and a bad parameter to USAGE (2)", async () => {
    const m = memoryStreams();
    expect(await runCli(["script", path.join(dir, "nope.txt")], { streams: m.streams })).toBe(5);
    expect((await run("compare %1 %2\n", [dir])).code).toBe(2);
  });

  it("refuses nested scripts", async () => {
    const r = await run("script other.txt\n");
    expect(r.code).toBe(2);
  });
});
