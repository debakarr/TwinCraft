import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../index";
import type { CliIoStreams } from "../output";

const streams: CliIoStreams = {
  stdout: () => {},
  stderr: () => {},
  isStdoutTty: false,
  isStderrTty: false,
};

describe("twincraft report --format xml", () => {
  it("writes an XML report and infers the format from the .xml extension", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tc-xml-"));
    try {
      await fsp.writeFile(path.join(dir, "a.txt"), "one\ntwo & <three>\n");
      await fsp.writeFile(path.join(dir, "b.txt"), "one\n2\n");
      const out = path.join(dir, "r.xml");
      const code = await runCli(
        ["report", path.join(dir, "a.txt"), path.join(dir, "b.txt"), "--output", out, "--quiet"],
        { streams }
      );
      expect(code).toBe(0);
      const xml = await fsp.readFile(out, "utf8");
      expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
      expect(xml).toContain('<report mode="text"');
      expect(xml).toContain("<entries>");
      expect(xml).not.toContain("<three>");
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
