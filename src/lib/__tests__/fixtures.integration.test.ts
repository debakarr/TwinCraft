import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { compareFolders, defaultFolderOptions } from "../folderOps";
import { storeDirectory } from "../fileStore";
import { mergeThreeWay } from "../merge3";
import { diffText } from "../textDiff";
import type { FolderEntry } from "@/types";

const FIXTURES = join(__dirname, "../../../fixtures");

function loadDir(absPath: string): Map<string, File> {
  const files = new Map<string, File>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        const rel = relative(absPath, full).split(sep).join("/");
        files.set(rel, new File([readFileSync(full)], name));
      }
    }
  };
  walk(absPath);
  return files;
}

function flatten(entries: FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of entries) {
    out.push(e);
    out.push(...flatten(e.children));
  }
  return out;
}

describe("fixtures/folders integration", () => {
  it("classifies the demo folder pair correctly", async () => {
    const lKey = storeDirectory("left", loadDir(join(FIXTURES, "folders/left")));
    const rKey = storeDirectory("right", loadDir(join(FIXTURES, "folders/right")));

    const res = await compareFolders(lKey, rKey, {
      ...defaultFolderOptions,
      include_hidden: true,
    });
    const byPath = new Map(flatten(res.entries).map((e) => [e.relative_path, e]));

    expect(byPath.get("readme.md")?.status).toBe("different");
    expect(byPath.get("src/app.js")?.status).toBe("equal");
    expect(byPath.get("config/settings.json")?.status).toBe("different");
    expect(byPath.get("docs/notes.txt")?.status).toBe("left_only");
    expect(byPath.get("docs/changelog.md")?.status).toBe("right_only");
    // same size, different bytes — content hash must catch it
    expect(byPath.get("data/blob.bin")?.status).toBe("different");

    const src = flatten(res.entries).find(
      (e) => e.is_directory && e.name === "src"
    );
    // helpers.js differs (whitespace-only) → src rolls up to folder_different
    expect(src?.status).toBe("folder_different");
  });

  it("hides .hidden contents unless include_hidden", async () => {
    const lKey = storeDirectory("left", loadDir(join(FIXTURES, "folders/left")));
    const rKey = storeDirectory("right", loadDir(join(FIXTURES, "folders/right")));

    const hidden = await compareFolders(lKey, rKey, defaultFolderOptions);
    expect(flatten(hidden.entries).some((e) => e.relative_path.startsWith(".hidden"))).toBe(false);

    const shown = await compareFolders(lKey, rKey, {
      ...defaultFolderOptions,
      include_hidden: true,
    });
    const secret = flatten(shown.entries).find(
      (e) => e.relative_path === ".hidden/secret.txt"
    );
    expect(secret?.status).toBe("different");
  });

  it("whitespace-only helper diffs: folder sees different, text mode can ignore", async () => {
    const lFiles = loadDir(join(FIXTURES, "folders/left"));
    const rFiles = loadDir(join(FIXTURES, "folders/right"));
    for (const f of [...lFiles.values(), ...rFiles.values()]) {
      Object.defineProperty(f, "lastModified", { value: 0 });
    }
    const lKey = storeDirectory("left", lFiles);
    const rKey = storeDirectory("right", rFiles);

    // CRC off: byte sizes differ (tabs vs spaces) → different regardless of mtime
    const res = await compareFolders(lKey, rKey, {
      ...defaultFolderOptions,
      compare_contents: false,
      include_hidden: false,
    });
    const helpers = flatten(res.entries).find(
      (e) => e.relative_path === "src/utils/helpers.js"
    );
    expect(helpers?.status).toBe("different");

    // Text mode: ignore_whitespace makes the pair equal
    const leftText = await lFiles.get("src/utils/helpers.js")!.text();
    const rightText = await rFiles.get("src/utils/helpers.js")!.text();
    expect(
      diffText(leftText, rightText, {
        ignore_whitespace: true,
        ignore_case: false,
        ignore_blank_lines: false,
      }).stats.modified_lines
    ).toBe(0);
  });
});

describe("fixtures/text sanity", () => {
  it("identical pair has zero differences", () => {
    const a = readFileSync(join(FIXTURES, "text/identical-a.txt"), "utf8");
    const b = readFileSync(join(FIXTURES, "text/identical-b.txt"), "utf8");
    expect(diffText(a, b).stats.modified_lines).toBe(0);
  });

  it("modified pair produces modified + inserted rows", () => {
    const a = readFileSync(join(FIXTURES, "text/modified-left.txt"), "utf8");
    const b = readFileSync(join(FIXTURES, "text/modified-right.txt"), "utf8");
    const r = diffText(a, b);
    expect(r.stats.modified_lines).toBeGreaterThan(0);
    expect(r.stats.inserted_lines).toBeGreaterThan(0);
  });

  it("CRLF twin matches its LF counterpart", () => {
    const crlf = readFileSync(join(FIXTURES, "text/crlf-windows.txt"), "utf8");
    const lf = readFileSync(join(FIXTURES, "text/crlf-unix.txt"), "utf8");
    expect(diffText(crlf, lf).stats.equal_lines).toBe(3);
  });
});

describe("fixtures/merge sanity", () => {
  it("clean trio auto-resolves with zero conflicts", () => {
    const base = readFileSync(join(FIXTURES, "merge/clean/base.txt"), "utf8");
    const left = readFileSync(join(FIXTURES, "merge/clean/left.txt"), "utf8");
    const right = readFileSync(join(FIXTURES, "merge/clean/right.txt"), "utf8");
    const r = mergeThreeWay(base, left, right);
    expect(r.conflict_count).toBe(0);
    const out = r.segments.flatMap((s) => s.output);
    expect(out).toContain("port = 9090");
    expect(out).toContain("host = example.com");
    expect(out).toContain("[tuning]");
    expect(out).toContain("level = debug");
  });

  it("conflict trio yields conflicts including modify/delete", () => {
    const base = readFileSync(join(FIXTURES, "merge/conflict/base.txt"), "utf8");
    const left = readFileSync(join(FIXTURES, "merge/conflict/left.txt"), "utf8");
    const right = readFileSync(join(FIXTURES, "merge/conflict/right.txt"), "utf8");
    const r = mergeThreeWay(base, left, right);
    // name + version form one adjacent-hunk conflict region; notes is modify/delete
    expect(r.conflict_count).toBeGreaterThanOrEqual(2);

    // notes: rewritten on left, deleted on right → conflict with empty right side
    const notesConflict = r.segments.find(
      (s) => !s.resolved && s.left_lines.some((l) => l.startsWith("notes:"))
    );
    expect(notesConflict).toBeDefined();
    expect(notesConflict!.right_lines).toEqual([]);

    // name/version region: both sides changed differently
    const headConflict = r.segments.find((s) => !s.resolved && s.base_start === 0);
    expect(headConflict?.left_lines).toContain("name = app-left");
    expect(headConflict?.right_lines).toContain("name = app-right");

    // single-sided changes auto-resolve into the output
    const out = r.segments.flatMap((s) => s.output);
    expect(out).toContain("license = Apache-2.0");
    expect(out).toContain("maintainers: alice, bob");
  });
});
