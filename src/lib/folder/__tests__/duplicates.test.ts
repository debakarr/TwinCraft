import { describe, expect, it } from "vitest";
import type { FolderEntry } from "@/types";
import {
  collectDuplicateCandidates,
  findDuplicates,
  renamePairOf,
  type DuplicateFile,
} from "../duplicates";

const enc = new TextEncoder();

function file(
  relative_path: string,
  status: FolderEntry["status"],
  left: string | null,
  right: string | null
): FolderEntry {
  return {
    name: relative_path.split("/").pop() ?? relative_path,
    relative_path,
    is_directory: false,
    status,
    left_size: left === null ? null : enc.encode(left).length,
    right_size: right === null ? null : enc.encode(right).length,
    left_modified: null,
    right_modified: null,
    children: [],
  };
}

function dir(relative_path: string, children: FolderEntry[]): FolderEntry {
  return { ...file(relative_path, "folder_different", null, null), is_directory: true, children };
}

function setup(entries: FolderEntry[], contents: Record<string, string>) {
  const read = async (f: DuplicateFile) => {
    const text = contents[`${f.side}:${f.path}`];
    if (text === undefined) throw new Error(`missing ${f.side}:${f.path}`);
    return enc.encode(text);
  };
  return { candidates: collectDuplicateCandidates(entries), read };
}

describe("folder duplicate finder", () => {
  const entries = [
    file("same.txt", "equal", "hello world", "hello world"),
    file("old/name.txt", "left_only", "moved content", null),
    dir("new", [file("new/renamed.txt", "right_only", null, "moved content")]),
    file("copy-a.txt", "left_only", "twin", null),
    file("copy-b.txt", "left_only", "twin", null),
    file("other.txt", "different", "abc", "xyz"),
    file("empty.txt", "right_only", null, ""),
  ];
  const contents = {
    "left:same.txt": "hello world",
    "right:same.txt": "hello world",
    "left:old/name.txt": "moved content",
    "right:new/renamed.txt": "moved content",
    "left:copy-a.txt": "twin",
    "left:copy-b.txt": "twin",
    "left:other.txt": "abc",
    "right:other.txt": "xyz",
    "right:empty.txt": "",
  };

  it("collects files from both sides, recursing into folders", () => {
    const { candidates } = setup(entries, contents);
    expect(candidates.map((c) => `${c.side}:${c.path}`)).toEqual([
      "left:same.txt",
      "right:same.txt",
      "left:old/name.txt",
      "right:new/renamed.txt",
      "left:copy-a.txt",
      "left:copy-b.txt",
      "left:other.txt",
      "right:other.txt",
      "right:empty.txt",
    ]);
  });

  it("finds renamed/moved files across sides and skips same-path equals", async () => {
    const { candidates, read } = setup(entries, contents);
    const res = await findDuplicates(candidates, read);
    expect(res.errors).toEqual([]);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0]).toMatchObject({
      size: 13,
      crossSide: true,
      files: [
        { side: "left", path: "old/name.txt" },
        { side: "right", path: "new/renamed.txt" },
      ],
    });
    // Only the moved pair is read: same.txt and other.txt only pair with themselves across sides,
    // and the one-sided copies can't form a cross-side group.
    expect(res.hashed).toBe(2);
    expect(renamePairOf(res.groups[0])).toMatchObject({
      left: { path: "old/name.txt", entryPath: "old/name.txt" },
      right: { path: "new/renamed.txt", entryPath: "new/renamed.txt" },
    });
  });

  it("scope 'all' also reports copies on one side", async () => {
    const { candidates, read } = setup(entries, contents);
    const res = await findDuplicates(candidates, read, { scope: "all" });
    expect(res.groups.map((g) => g.files.map((f) => f.path))).toEqual([
      ["old/name.txt", "new/renamed.txt"],
      ["copy-a.txt", "copy-b.txt"],
    ]);
    expect(res.groups[1].crossSide).toBe(false);
  });

  it("keeps a same-path pair when an extra copy joins it", async () => {
    const tree = [
      file("a.txt", "equal", "data!", "data!"),
      file("b.txt", "right_only", null, "data!"),
    ];
    const { candidates, read } = setup(tree, {
      "left:a.txt": "data!",
      "right:a.txt": "data!",
      "right:b.txt": "data!",
    });
    const res = await findDuplicates(candidates, read);
    expect(res.groups[0].files.map((f) => `${f.side}:${f.path}`)).toEqual([
      "left:a.txt",
      "right:a.txt",
      "right:b.txt",
    ]);
    expect(renamePairOf(res.groups[0])).toBeNull();
  });

  it("does not group files of equal size but different bytes, and reports read errors", async () => {
    const tree = [
      file("x.txt", "left_only", "aaaa", null),
      file("y.txt", "right_only", null, "bbbb"),
      file("z.txt", "right_only", null, "cccc"),
    ];
    const { candidates, read } = setup(tree, { "left:x.txt": "aaaa", "right:y.txt": "bbbb" });
    const progress: number[] = [];
    const res = await findDuplicates(candidates, read, { onProgress: (d) => progress.push(d) });
    expect(res.groups).toEqual([]);
    expect(res.errors.map((e) => e.file.path)).toEqual(["z.txt"]);
    expect(progress).toEqual([1, 2, 3]);
  });
});
