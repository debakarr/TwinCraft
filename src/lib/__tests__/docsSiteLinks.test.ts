import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(__dirname, "../../../scripts/build-docs.mjs");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function site(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-links-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

async function check(dir: string): Promise<string[]> {
  const mod = (await import(/* @vite-ignore */ SCRIPT)) as { checkLinks(dir: string): string[] };
  return mod.checkLinks(dir);
}

describe("docs site link checker", () => {
  it("accepts working pages, anchors and assets", async () => {
    const dir = site({
      "index.html": '<a href="guides/a.html#top">a</a><img src="assets/x.png">',
      "guides/a.html": '<h1 id="top">A</h1><a href="../index.html">home</a><a href="#top">up</a>',
      "assets/x.png": "x",
    });
    expect(await check(dir)).toEqual([]);
  });

  it("reports a missing page, a missing asset and a missing anchor", async () => {
    const dir = site({
      "index.html": '<a href="nope.html">x</a><img src="assets/gone.png"><a href="guides/a.html#missing">y</a>',
      "guides/a.html": '<h1 id="top">A</h1>',
    });
    const errors = await check(dir);
    expect(errors).toHaveLength(3);
    expect(errors.join("\n")).toMatch(/missing nope\.html/);
    expect(errors.join("\n")).toMatch(/missing assets\/gone\.png/);
    expect(errors.join("\n")).toMatch(/no anchor #missing/);
  });

  it("ignores external links and the bundled app", async () => {
    const dir = site({
      "index.html": '<a href="https://example.com/x">e</a><a href="app/index.html">app</a>',
    });
    expect(await check(dir)).toEqual([]);
  });
});
