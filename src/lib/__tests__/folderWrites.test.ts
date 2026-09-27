import { describe, it, expect } from "vitest";
import { compareFolders, copyToSide, defaultFolderOptions, deleteEntry, syncFolders } from "../folderOps";
import { getStoredEntry, storeDirectory } from "../fileStore";

/**
 * Minimal in-memory FileSystemDirectoryHandle: enough surface for the
 * write paths in folderOps (getDirectoryHandle / getFileHandle /
 * createWritable / removeEntry), with case-sensitive names like ext4.
 */
type Node = { kind: "file"; data: string } | { kind: "directory"; children: Map<string, Node> };

function dirHandle(node: Extract<Node, { kind: "directory" }>, name: string, failWrites = false) {
  const h = {
    kind: "directory" as const,
    name,
    async getDirectoryHandle(child: string, opts?: { create?: boolean }) {
      let n = node.children.get(child);
      if (!n && opts?.create) node.children.set(child, (n = { kind: "directory", children: new Map() }));
      if (!n || n.kind !== "directory") throw new DOMException(child, "NotFoundError");
      return dirHandle(n, child, failWrites);
    },
    async getFileHandle(child: string, opts?: { create?: boolean }) {
      let n = node.children.get(child);
      if (!n && opts?.create) node.children.set(child, (n = { kind: "file", data: "" }));
      if (!n || n.kind !== "file") throw new DOMException(child, "NotFoundError");
      const file = n;
      return {
        kind: "file" as const,
        name: child,
        async createWritable() {
          let pending = file.data;
          return {
            async write(b: Blob | ArrayBuffer) {
              if (failWrites) throw new Error("disk full");
              pending = b instanceof Blob ? await b.text() : new TextDecoder().decode(b);
            },
            async close() {
              file.data = pending;
            },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(child: string) {
      if (!node.children.delete(child)) throw new DOMException(child, "NotFoundError");
    },
  };
  return h as unknown as FileSystemDirectoryHandle;
}

function makeSide(name: string, files: Record<string, string>, failWrites = false) {
  const root: Extract<Node, { kind: "directory" }> = { kind: "directory", children: new Map() };
  const map = new Map<string, File>();
  for (const [path, data] of Object.entries(files)) {
    const parts = path.split("/");
    let dir = root;
    for (const p of parts.slice(0, -1)) {
      let n = dir.children.get(p);
      if (!n) dir.children.set(p, (n = { kind: "directory", children: new Map() }));
      dir = n as typeof root;
    }
    dir.children.set(parts[parts.length - 1], { kind: "file", data });
    map.set(path, new File([data], parts[parts.length - 1]));
  }
  const key = storeDirectory(name, map, dirHandle(root, name, failWrites));
  const read = (path: string): string | undefined => {
    let n: Node | undefined = root;
    for (const p of path.split("/")) n = n?.kind === "directory" ? n.children.get(p) : undefined;
    return n?.kind === "file" ? n.data : undefined;
  };
  return { key, read };
}

describe("folder write operations", () => {
  it("copies a file into a new nested directory and updates the stored map", async () => {
    const L = makeSide("L", { "a/b/new.txt": "hello" });
    const R = makeSide("R", {});
    await copyToSide("left-to-right", L.key, R.key, "a/b/new.txt");
    expect(R.read("a/b/new.txt")).toBe("hello");
    const entry = getStoredEntry(R.key);
    expect(entry?.kind === "dir" && entry.files.has("a/b/new.txt")).toBe(true);
  });

  it("overwrites the existing differently-cased file instead of creating a sibling", async () => {
    const L = makeSide("L", { "Readme.md": "new" });
    const R = makeSide("R", { "README.md": "old" });
    const res = await compareFolders(L.key, R.key, defaultFolderOptions);
    expect(res.entries[0].status).toBe("different");
    await copyToSide("left-to-right", L.key, R.key, "Readme.md");
    expect(R.read("README.md")).toBe("new");
    expect(R.read("Readme.md")).toBeUndefined();
    // and the reverse direction finds the source despite the case mismatch
    await copyToSide("right-to-left", L.key, R.key, "Readme.md");
    expect(L.read("Readme.md")).toBe("new");
  });

  it("deletes a directory subtree from disk and from the stored map", async () => {
    const R = makeSide("R", { "dir/x.txt": "1", "dir/sub/y.txt": "2", "keep.txt": "3" });
    const L = makeSide("L", {});
    await deleteEntry("right", L.key, R.key, "dir");
    expect(R.read("dir/x.txt")).toBeUndefined();
    expect(R.read("keep.txt")).toBe("3");
    const entry = getStoredEntry(R.key);
    expect(entry?.kind === "dir" && [...entry.files.keys()]).toEqual(["keep.txt"]);
  });

  it("mirror copies changed/left-only files and deletes right-only files", async () => {
    const L = makeSide("L", { "same.txt": "s", "changed.txt": "new", "only-left.txt": "l" });
    const R = makeSide("R", { "same.txt": "s", "changed.txt": "old", "only-right.txt": "r" });
    const res = await compareFolders(L.key, R.key, defaultFolderOptions);
    const out = await syncFolders(res, L.key, R.key, "mirror");
    expect(out).toEqual({ copied: 2, deleted: 1, skipped_conflicts: 0, errors: [] });
    expect(R.read("changed.txt")).toBe("new");
    expect(R.read("only-left.txt")).toBe("l");
    expect(R.read("only-right.txt")).toBeUndefined();
  });

  it("a failed write leaves the target and stored map untouched and is reported", async () => {
    const L = makeSide("L", { "f.txt": "new" });
    const R = makeSide("R", { "f.txt": "old!" }, true);
    const res = await compareFolders(L.key, R.key, defaultFolderOptions);
    const out = await syncFolders(res, L.key, R.key, "left-to-right");
    expect(out.copied).toBe(0);
    expect(out.errors[0]).toContain("disk full");
    expect(R.read("f.txt")).toBe("old!");
  });

  it("compares large equal-size files by streaming chunks", async () => {
    const big = "x".repeat(9 * 1024 * 1024);
    const L = makeSide("L", { "big.bin": big, "tail.bin": big + "a" });
    const R = makeSide("R", { "big.bin": big, "tail.bin": big + "b" });
    const res = await compareFolders(L.key, R.key, defaultFolderOptions);
    const byName = new Map(res.entries.map((e) => [e.name, e.status]));
    expect(byName.get("big.bin")).toBe("equal");
    expect(byName.get("tail.bin")).toBe("different");
  });
});
