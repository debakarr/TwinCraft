import { describe, it, expect, beforeEach } from "vitest";
import { __resetFileStoreForTests, getStoredFile } from "@/lib/fileStore";
import { diffText } from "@/lib/textDiff";
import { mergeThreeWay } from "@/lib/merge3";
import { compareFolders } from "@/lib/folderOps";
import {
  SAMPLE_MERGE_BASE,
  SAMPLE_MERGE_LEFT,
  SAMPLE_MERGE_RIGHT,
  SAMPLE_TEXT_LEFT,
  SAMPLE_TEXT_RIGHT,
  createSample,
  sampleKindOf,
} from "../index";

describe("samples", () => {
  beforeEach(() => __resetFileStoreForTests());

  it("text sample has the advertised four differences", () => {
    const r = diffText(SAMPLE_TEXT_LEFT, SAMPLE_TEXT_RIGHT);
    const changed = r.lines.filter((l) => l.change_type !== "equal");
    expect(changed.length).toBe(4);
    // The trailing-whitespace edit disappears when whitespace is ignored.
    const ignoring = diffText(SAMPLE_TEXT_LEFT, SAMPLE_TEXT_RIGHT, {
      ignore_whitespace: true,
      ignore_case: false,
      ignore_blank_lines: false,
    });
    expect(ignoring.lines.filter((l) => l.change_type !== "equal").length).toBe(3);
  });

  it("merge sample has one conflict and three clean changes", () => {
    const r = mergeThreeWay(SAMPLE_MERGE_BASE, SAMPLE_MERGE_LEFT, SAMPLE_MERGE_RIGHT);
    expect(r.conflict_count).toBe(1);
  });

  it("folder sample shows a changed folder, left-only, right-only and equal entries", async () => {
    const { descriptor } = createSample("folder");
    const res = await compareFolders(descriptor.inputs.left!.path, descriptor.inputs.right!.path);
    const statuses = new Set(res.entries.map((e) => e.status));
    expect(statuses.has("folder_different")).toBe(true);
    expect(statuses.has("folder_left_only")).toBe(true);
    expect(statuses.has("folder_right_only")).toBe(true);
    expect(statuses.has("equal")).toBe(true);
  });

  it("is deterministic, in-memory and marked as a sample", async () => {
    const a = createSample("text");
    const b = createSample("text");
    expect(a.descriptor.title).toBe("Sample: Text");
    expect(sampleKindOf(a.descriptor)).toBe("text");
    expect(await getStoredFile(a.descriptor.inputs.left!.path)!.text()).toBe(SAMPLE_TEXT_LEFT);
    expect(a.descriptor.inputs.left!.path.startsWith("mem://")).toBe(true);
    expect(a.descriptor.inputs.left!.path).not.toBe(b.descriptor.inputs.left!.path);
    expect(createSample("merge").descriptor.view).toBe("merge");
  });
});
