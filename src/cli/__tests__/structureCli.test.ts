import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExitCode } from "../exit";
import { runCli } from "../index";
import type { CliIoStreams, CliJsonEnvelope } from "../output";

function memoryStreams() {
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
  return { streams, out: () => stdout, err: () => stderr };
}

let dir: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-structure-"));
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<string> {
  const full = path.join(dir, rel);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, content);
  return full;
}

describe("CLI structure compare", () => {
  it("compares JSON against YAML by path with --view structure", async () => {
    const a = await write("app.json", '{"name":"api","replicas":2,"tags":["a","b"]}\n');
    const b = await write("app.yaml", "replicas: 3\nname: api\ntags: [b, a]\n");

    const io = memoryStreams();
    expect(
      await runCli(["compare", a, b, "--view", "structure", "--array-match", "unordered", "--json"], {
        streams: io.streams,
      })
    ).toBe(ExitCode.DIFFERENT);
    const env = JSON.parse(io.out()) as CliJsonEnvelope;
    const result = env.result as { mode: string; changes: Array<{ pathText: string; kind: string }> };
    expect(result.mode).toBe("structure");
    expect(result.changes.map((c) => [c.kind, c.pathText])).toEqual([["changed", "$.replicas"]]);

    const io2 = memoryStreams();
    expect(
      await runCli(
        ["compare", a, b, "--view", "structure", "--array-match", "unordered", "--ignore-key", "replicas"],
        { streams: io2.streams }
      )
    ).toBe(ExitCode.OK);
  });

  it("reports parse errors with PARSE_ERROR", async () => {
    const a = await write("bad.json", "{oops");
    const b = await write("ok.json", "{}");
    const io = memoryStreams();
    expect(await runCli(["compare", a, b, "--view", "structure"], { streams: io.streams })).toBe(
      ExitCode.PARSE_ERROR
    );
    expect(io.err()).toMatch(/not valid JSON/);
  });

  it("rejects an unknown --array-match", async () => {
    const a = await write("a.json", "{}");
    const io = memoryStreams();
    expect(
      await runCli(["compare", a, a, "--view", "structure", "--array-match", "sorted"], { streams: io.streams })
    ).toBe(ExitCode.USAGE);
  });

  it("treats reformatted JSON as equal in folder compare with --quick structure", async () => {
    await write("left/c.json", '{"x":1,"y":[1,2]}');
    await write("right/c.json", '{\n  "y": [1, 2],\n  "x": 1\n}\n');
    await write("left/notes.txt", "same\n");
    await write("right/notes.txt", "same\n");

    const binary = memoryStreams();
    expect(
      await runCli(["compare", path.join(dir, "left"), path.join(dir, "right"), "--quick", "binary"], {
        streams: binary.streams,
      })
    ).toBe(ExitCode.DIFFERENT);

    const io = memoryStreams();
    expect(
      await runCli(["compare", path.join(dir, "left"), path.join(dir, "right"), "--quick", "structure", "--json"], {
        streams: io.streams,
      })
    ).toBe(ExitCode.OK);
    const env = JSON.parse(io.out()) as CliJsonEnvelope;
    const entries = (env.result as { entries: Array<{ relativePath: string; status: string; method?: string }> })
      .entries;
    expect(entries.find((e) => e.relativePath === "c.json")).toMatchObject({ status: "equal" });
  });

  it("writes structure reports", async () => {
    const a = await write("a.json", '{"a":1,"b":true}');
    const b = await write("b.yml", "a: 2\nc: x\n");
    const io = memoryStreams();
    await runCli(["report", a, b, "--view", "structure", "--format", "txt"], { streams: io.streams });
    expect(io.out()).toContain("~ $.a 1 -> 2");
    expect(io.out()).toContain("- $.b = true");
    expect(io.out()).toContain('+ $.c = "x"');
  });
});
