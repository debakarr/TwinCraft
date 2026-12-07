import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExitCode } from "../exit";
import { runCli } from "../index";
import type { CliIoStreams, CliJsonEnvelope } from "../output";

function memoryStreams() {
  let stdout = "";
  const streams: CliIoStreams = {
    stdout: (s) => {
      stdout += s;
    },
    stderr: () => {},
    isStdoutTty: false,
    isStderrTty: false,
  };
  return { streams, out: () => stdout };
}

let dir: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-dups-"));
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

async function write(rel: string, content: string) {
  const full = path.join(dir, rel);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, content);
}

describe("CLI folder compare --duplicates", () => {
  beforeEach(async () => {
    await write("left/same.txt", "identical");
    await write("left/docs/guide.md", "# Guide\nmoved");
    await write("right/same.txt", "identical");
    await write("right/manual/guide-v2.md", "# Guide\nmoved");
  });

  it("lists files with identical content at different paths in JSON", async () => {
    const io = memoryStreams();
    const code = await runCli(
      ["compare", path.join(dir, "left"), path.join(dir, "right"), "--duplicates", "--json"],
      { streams: io.streams }
    );
    expect(code).toBe(ExitCode.DIFFERENT);
    const env = JSON.parse(io.out()) as CliJsonEnvelope;
    const result = env.result as {
      duplicates: Array<{ size: number; files: Array<{ side: string; path: string }> }>;
    };
    expect(result.duplicates).toEqual([
      {
        size: 13,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        files: [
          { side: "left", path: "docs/guide.md" },
          { side: "right", path: "manual/guide-v2.md" },
        ],
      },
    ]);
  });

  it("prints groups in text mode and leaves JSON unchanged without the flag", async () => {
    const io = memoryStreams();
    await runCli(["compare", path.join(dir, "left"), path.join(dir, "right"), "--duplicates"], {
      streams: io.streams,
    });
    expect(io.out()).toContain("Duplicates (1 group):");
    expect(io.out()).toContain("L docs/guide.md");
    expect(io.out()).toContain("R manual/guide-v2.md");

    const io2 = memoryStreams();
    await runCli(["compare", path.join(dir, "left"), path.join(dir, "right"), "--json"], {
      streams: io2.streams,
    });
    expect((JSON.parse(io2.out()) as CliJsonEnvelope).result).not.toHaveProperty("duplicates");
  });
});
