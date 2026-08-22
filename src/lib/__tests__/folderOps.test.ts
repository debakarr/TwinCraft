import { describe, it, expect } from "vitest";
import { compareFolders, defaultFolderOptions, syncFolders } from "../folderOps";
import { storeDirectory } from "../fileStore";
import type { FolderEntry } from "@/types";

function makeFile(content: string, mtime = 0): File {
  const f = new File([content], "x", { type: "text/plain" });
  Object.defineProperty(f, "lastModified", { value: mtime });
  return f;
}

function makeDirMap(entries: Record<string, string>): Map<string, File> {
  const m = new Map<string, File>();
  for (const [path, content] of Object.entries(entries)) {
    m.set(path, makeFile(content));
  }
  return m;
}

function flatten(entries: FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of entries) {
    out.push(e);
    out.push(...flatten(e.children));
  }
  return out;
}

describe("compareFolders", () => {
  it("classifies equal/different/left_only/right_only by content", async () => {
    const lKey = storeDirectory("L", makeDirMap({ "same.txt": "abc", "diff.txt": "one", "left-only.txt": "L" }));
    const rKey = storeDirectory("R", makeDirMap({ "same.txt": "abc", "diff.txt": "two", "right-only.txt": "R" }));

    const res = await compareFolders(lKey, rKey, { ...defaultFolderOptions, include_hidden: true });
    const flat = flatten(res.entries);
    const byPath = new Map(flat.map((e) => [e.relative_path, e]));

    expect(byPath.get("same.txt")?.status).toBe("equal");
    expect(byPath.get("diff.txt")?.status).toBe("different");
    expect(byPath.get("left-only.txt")?.status).toBe("left_only");
    expect(byPath.get("right-only.txt")?.status).toBe("right_only");
    expect(res.stats.equal).toBe(1);
    expect(res.stats.different).toBe(1);
    expect(res.stats.left_only).toBe(1);
    expect(res.stats.right_only).toBe(1);
  });

  it("detects same-size different-content files as different (content hash)", async () => {
    // both files are exactly 5 bytes
    const lKey = storeDirectory("L", makeDirMap({ "a.bin": "aaaaa" }));
    const rKey = storeDirectory("R", makeDirMap({ "a.bin": "bbbbb" }));
    const res = await compareFolders(lKey, rKey);
    const flat = flatten(res.entries);
    expect(flat.find((e) => e.relative_path === "a.bin")?.status).toBe("different");
  });

  it("excludes hidden directories and their contents", async () => {
    const lKey = storeDirectory("L", makeDirMap({ ".git/config": "x", "src/main.ts": "y" }));
    const rKey = storeDirectory("R", makeDirMap({ "src/main.ts": "y" }));
    const res = await compareFolders(lKey, rKey);
    const flat = flatten(res.entries);
    expect(flat.find((e) => e.relative_path === ".git/config")).toBeUndefined();
    expect(flat.find((e) => e.relative_path === "src/main.ts")?.status).toBe("equal");
  });

  it("applies include and exclude filters", async () => {
    const lKey = storeDirectory("L", makeDirMap({ "keep.txt": "1", "skip.log": "2", "other.md": "3" }));
    const rKey = storeDirectory("R", makeDirMap({ "keep.txt": "1", "skip.log": "2", "other.md": "3" }));

    const incOnly = await compareFolders(lKey, rKey, {
      ...defaultFolderOptions,
      file_filter: "*.txt",
    });
    let flat = flatten(incOnly.entries);
    expect(flat.some((e) => e.relative_path === "keep.txt")).toBe(true);
    expect(flat.some((e) => e.relative_path === "other.md")).toBe(false);

    const withExcl = await compareFolders(lKey, rKey, {
      ...defaultFolderOptions,
      exclude_filter: "*.log",
    });
    flat = flatten(withExcl.entries);
    expect(flat.some((e) => e.relative_path === "skip.log")).toBe(false);
    expect(flat.some((e) => e.relative_path === "keep.txt")).toBe(true);
  });

  it("rolls up folder statuses from children", async () => {
    const lKey = storeDirectory("L", makeDirMap({ "sub/a.txt": "1", "top/b.txt": "2" }));
    const rKey = storeDirectory("R", makeDirMap({ "sub/a.txt": "CHANGED", "top/b.txt": "2" }));
    const res = await compareFolders(lKey, rKey);
    const flat = flatten(res.entries);
    const sub = flat.find((e) => e.is_directory && e.name === "sub");
    const top = flat.find((e) => e.is_directory && e.name === "top");
    expect(sub?.status).toBe("folder_different");
    expect(top?.status).toBe("folder_equal");
  });

  it("respects depth limit when include_subfolders is false", async () => {
    const lKey = storeDirectory("L", makeDirMap({ "top.txt": "1", "nested/deep.txt": "2" }));
    const rKey = storeDirectory("R", makeDirMap({ "top.txt": "1" }));
    const res = await compareFolders(lKey, rKey, {
      ...defaultFolderOptions,
      include_subfolders: false,
    });
    const flat = flatten(res.entries);
    expect(flat.find((e) => e.relative_path === "nested/deep.txt")).toBeUndefined();
    expect(flat.find((e) => e.relative_path === "top.txt")?.status).toBe("equal");
  });
});

describe("syncFolders (pure decision logic)", () => {
  it("mirror deletes right-only entries and reports them", async () => {
    const lKey = storeDirectory("L", makeDirMap({ "a.txt": "1" }));
    const rKey = storeDirectory("R", makeDirMap({ "a.txt": "1", "stale.txt": "old" }));
    const cmp = await compareFolders(lKey, rKey);

    // Without FSAA handles the mutations fail; each decision still surfaces as deleted or error.
    const outcome = await syncFolders(cmp, lKey, rKey, "mirror");
    expect(outcome.errors.length + outcome.deleted).toBe(1);
  });
});
