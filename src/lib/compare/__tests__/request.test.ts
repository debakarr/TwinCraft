import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPARE_DEFAULT_MESSAGES,
  LAUNCHER_COMMAND_DESCRIPTORS,
  MAX_RECENT_PATHS_PER_SLOT,
  VALIDATION_HEADER_BYTES,
  buildSessionFromRequest,
  clearRecentPathsInMap,
  executeLauncherCommand,
  filterRecentPaths,
  formatCompareMessage,
  getRecentPaths,
  inputRefDisplayName,
  inputRefToPath,
  normalizeComparablePath,
  parseCompareDeepLink,
  pathToInputRef,
  providerOfPath,
  recordRecentPathInMap,
  sanitizeRecentPathsMap,
  suggestCounterpartPath,
  swapRequestBaseWithLeft,
  swapRequestSides,
  switchCompareMode,
  validateCompareRequest,
  validateCompareRequestSync,
  type CompareRequest,
  type RecentPathsMap,
} from "@/lib/compare";
import { __resetFileStoreForTests, storeFile } from "@/lib/fileStore";
import { DefaultProviderRegistry, MemoryProvider } from "@/lib/fs";
import { perfBudget } from "@/test/perfBudget";

const encoder = new TextEncoder();

async function makeTestRegistry(
  files: Record<string, string | Uint8Array>,
  opts?: { readSpy?: (path: string, length?: number) => void }
): Promise<{ registry: DefaultProviderRegistry; provider: MemoryProvider }> {
  const provider = new MemoryProvider({ id: "memory", label: "Test Memory" });
  for (const [p, content] of Object.entries(files)) {
    const clean = p.replace(/^\/+/, "");
    const slash = clean.lastIndexOf("/");
    if (slash > 0) {
      await provider.mkdir(`memory://${clean.slice(0, slash)}`, { recursive: true });
    }
    const bytes = typeof content === "string" ? encoder.encode(content) : content;
    await provider.write(`memory://${clean}`, bytes);
  }
  if (opts?.readSpy) {
    const origRead = provider.read.bind(provider);
    provider.read = (path, readOpts) => {
      opts.readSpy?.(path, readOpts?.length);
      return origRead(path, readOpts);
    };
  }
  const registry = new DefaultProviderRegistry();
  registry.register(provider);
  return { registry, provider };
}

describe("CompareRequest path normalization & helpers", () => {
  it("normalizes comparable paths without mutating provider boundaries", () => {
    expect(normalizeComparablePath("memory:///dir/file.ts")).toBe("memory://dir/file.ts");
    expect(normalizeComparablePath("  /Users/dev/project///  ")).toBe("/Users/dev/project");
    expect(normalizeComparablePath("C:\\work\\file.txt")).toBe("C:/work/file.txt");
    expect(normalizeComparablePath("C:\\")).toBe("C:/");
    expect(normalizeComparablePath("/")).toBe("/");
  });

  it("converts raw paths, stored keys, and sample refs to InputRef and back", () => {
    const pRef = pathToInputRef("memory://a/b.ts");
    expect(pRef).toEqual({ kind: "path", path: "memory://a/b.ts", provider: "memory" });
    expect(inputRefToPath(pRef)).toBe("memory://a/b.ts");
    expect(inputRefDisplayName(pRef)).toBe("b.ts");
    expect(providerOfPath("memory://a/b.ts")).toBe("memory");

    const sRef = pathToInputRef("sample://demo-ts");
    expect(sRef).toEqual({ kind: "sample", sampleId: "demo-ts" });
    expect(inputRefToPath(sRef)).toBe("sample://demo-ts");

    const memRef = pathToInputRef("mem://f1/hello.txt");
    expect(memRef).toEqual({ kind: "stored", key: "mem://f1/hello.txt", displayName: "hello.txt" });
    expect(inputRefDisplayName(memRef)).toBe("hello.txt");

    expect(pathToInputRef("   ")).toBeNull();
  });

  it("formats localized messages with parameter interpolation", () => {
    expect(COMPARE_DEFAULT_MESSAGES["compare.validation.mergeNeedsBase"]).toBeTruthy();
    expect(formatCompareMessage("compare.validation.required.file", { slot: "left" })).toBe(
      "Choose a file for the left side."
    );
  });
});

describe("CompareRequest validation matrix", () => {
  beforeEach(() => {
    __resetFileStoreForTests();
  });

  afterEach(() => {
    __resetFileStoreForTests();
  });

  it("validates required slots and merge-needs-base synchronously", () => {
    const filesEmpty = validateCompareRequestSync({ mode: "files", left: null, right: null });
    expect(filesEmpty.valid).toBe(false);
    expect(filesEmpty.blockingIssues.map((i) => `${i.slot}:${i.code}`)).toEqual([
      "left:required",
      "right:required",
    ]);

    const mergeNoBase = validateCompareRequestSync({
      mode: "merge",
      left: pathToInputRef("memory://l.txt"),
      right: pathToInputRef("memory://r.txt"),
      base: null,
    });
    expect(mergeNoBase.valid).toBe(false);
    expect(mergeNoBase.blockingIssues.map((i) => `${i.slot}:${i.code}`)).toEqual([
      "base:merge-needs-base",
    ]);
  });

  it("rejects control characters in untrusted paths", () => {
    const res = validateCompareRequestSync({
      mode: "files",
      left: { kind: "path", path: "memory://bad\u0000name.txt" },
      right: { kind: "path", path: "memory://ok.txt" },
    });
    expect(res.valid).toBe(false);
    expect(res.blockingIssues[0]).toMatchObject({ slot: "left", code: "unreadable" });
  });

  it("same-path warns for files and blocks for folders; base-equals-side warns for merge", async () => {
    const { registry } = await makeTestRegistry({
      "a.txt": "hello",
      "dir/x.txt": "x",
    });

    const sameFile = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://a.txt"),
        right: pathToInputRef("memory://a.txt"),
      },
      { registry }
    );
    expect(sameFile.valid).toBe(true);
    expect(sameFile.warningIssues).toContainEqual(
      expect.objectContaining({ slot: "right", code: "same-path", severity: "warning" })
    );

    const sameFolder = await validateCompareRequest(
      {
        mode: "folders",
        left: pathToInputRef("memory://dir"),
        right: pathToInputRef("memory://dir"),
      },
      { registry }
    );
    expect(sameFolder.valid).toBe(false);
    expect(sameFolder.blockingIssues).toContainEqual(
      expect.objectContaining({ slot: "right", code: "same-path", severity: "error" })
    );

    const baseEqLeft = await validateCompareRequest(
      {
        mode: "merge",
        left: pathToInputRef("memory://a.txt"),
        base: pathToInputRef("memory://a.txt"),
        right: pathToInputRef("memory://dir/x.txt"),
      },
      { registry }
    );
    expect(baseEqLeft.valid).toBe(true);
    expect(baseEqLeft.warningIssues).toContainEqual(
      expect.objectContaining({ slot: "base", code: "base-equals-side", severity: "warning" })
    );
  });

  it("detects not-found, wrong-kind, permission (EACCES), and symlink cycle (ELOOP)", async () => {
    const { registry, provider } = await makeTestRegistry({
      "file.txt": "hello",
      "folder/nested.txt": "nested",
      "secret.txt": "top secret",
    });
    provider.addFault({ op: "stat", match: "secret.txt", errorCode: "EACCES" });
    provider.addSymlink("memory://loopA", "loopB");
    provider.addSymlink("memory://loopB", "loopA");

    const missing = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://missing.txt"),
        right: pathToInputRef("memory://file.txt"),
      },
      { registry }
    );
    expect(missing.valid).toBe(false);
    expect(missing.blockingIssues[0]).toMatchObject({ slot: "left", code: "not-found" });

    const folderInFiles = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://folder"),
        right: pathToInputRef("memory://file.txt"),
      },
      { registry }
    );
    expect(folderInFiles.valid).toBe(false);
    expect(folderInFiles.blockingIssues[0]).toMatchObject({
      slot: "left",
      code: "wrong-kind",
      messageKey: "compare.validation.wrongKind.expectFile",
    });

    const fileInFolders = await validateCompareRequest(
      {
        mode: "folders",
        left: pathToInputRef("memory://file.txt"),
        right: pathToInputRef("memory://folder"),
      },
      { registry }
    );
    expect(fileInFolders.valid).toBe(false);
    expect(fileInFolders.blockingIssues[0]).toMatchObject({
      slot: "left",
      code: "wrong-kind",
      messageKey: "compare.validation.wrongKind.expectFolder",
    });

    const permAndCycle = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://secret.txt"),
        right: pathToInputRef("memory://loopA"),
      },
      { registry }
    );
    expect(permAndCycle.valid).toBe(false);
    expect(permAndCycle.blockingIssues).toContainEqual(
      expect.objectContaining({ slot: "left", code: "permission" })
    );
    expect(permAndCycle.blockingIssues).toContainEqual(
      expect.objectContaining({ slot: "right", code: "cycle" })
    );
  });

  it("flags dead mem:// stored keys with recovery metadata without losing the other side", async () => {
    const liveKey = storeFile(new File(["live"], "live.txt"));
    expect(liveKey).toMatch(/^mem:\/\//);

    const res = await validateCompareRequest({
      mode: "files",
      left: pathToInputRef("mem://f999/dead.txt"),
      right: pathToInputRef(liveKey),
    });
    expect(res.valid).toBe(false);
    expect(res.blockingIssues).toContainEqual(
      expect.objectContaining({
        slot: "left",
        code: "not-found",
        messageKey: "compare.validation.deadStoredKey",
        values: expect.objectContaining({ deadStoredKey: true }),
      })
    );
    expect(res.slots.right?.kind).toBe("file");
  });

  it("warns on unsupported extensions, offers text override only when likely text, and blocks binary merge", async () => {
    const { registry } = await makeTestRegistry({
      "notes.dat": "plain ascii records\nrow 2\n",
      "other.dat": "plain ascii records\nrow 3\n",
      "prog.exe": new Uint8Array([0x4d, 0x5a, 0x00, 0x03, 0x90, 0x00]),
    });

    const textDat = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://notes.dat"),
        right: pathToInputRef("memory://other.dat"),
      },
      { registry }
    );
    expect(textDat.valid).toBe(true);
    expect(textDat.warningIssues).toContainEqual(
      expect.objectContaining({
        slot: "left",
        code: "unsupported",
        values: expect.objectContaining({ likelyText: true }),
      })
    );

    const overridden = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://notes.dat"),
        right: pathToInputRef("memory://other.dat"),
        overrideUnsupportedAsText: true,
      },
      { registry }
    );
    expect(overridden.warningIssues.filter((i) => i.code === "unsupported")).toHaveLength(0);
    expect(overridden.resolvedView).toBe("text");
    expect(overridden.resolvedFormat?.id).toBe("text.plain");

    const binExe = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://prog.exe"),
        right: pathToInputRef("memory://prog.exe"),
      },
      { registry }
    );
    const exeWarn = binExe.warningIssues.find((i) => i.code === "unsupported");
    expect(exeWarn?.values?.likelyText).toBe(false);

    const binMerge = await validateCompareRequest(
      {
        mode: "merge",
        left: pathToInputRef("memory://prog.exe"),
        base: pathToInputRef("memory://notes.dat"),
        right: pathToInputRef("memory://other.dat"),
      },
      { registry }
    );
    expect(binMerge.valid).toBe(false);
    expect(binMerge.blockingIssues).toContainEqual(
      expect.objectContaining({ slot: "left", code: "unsupported" })
    );
  });

  it("never reads entire 1 GiB virtual files during validation (bounded <= 8 KiB header) and completes under 100 ms", async () => {
    const readLengths: number[] = [];
    const { registry, provider } = await makeTestRegistry(
      {},
      {
        readSpy: (_path, len) => {
          readLengths.push(len ?? -1);
        },
      }
    );
    const oneGiB = 1024 * 1024 * 1024;
    provider.setVirtualFile("memory://big-left.ts", {
      size: oneGiB,
      fillChunk: (_offset, target) => target.fill(0x61),
    });
    provider.setVirtualFile("memory://big-right.ts", {
      size: oneGiB,
      fillChunk: (_offset, target) => target.fill(0x62),
    });

    const start = performance.now();
    const res = await validateCompareRequest(
      {
        mode: "files",
        left: pathToInputRef("memory://big-left.ts"),
        right: pathToInputRef("memory://big-right.ts"),
      },
      { registry }
    );
    const elapsedMs = performance.now() - start;
    console.log(
      `[bench:quick-compare-validate] 2x 1 GiB files validated in ${elapsedMs.toFixed(2)} ms (bytes read: ${readLengths.join(", ")})`
    );

    expect(res.valid).toBe(true);
    expect(res.slots.left?.sampleBytesRead).toBe(VALIDATION_HEADER_BYTES);
    expect(res.slots.right?.sampleBytesRead).toBe(VALIDATION_HEADER_BYTES);
    expect(readLengths).toEqual([VALIDATION_HEADER_BYTES, VALIDATION_HEADER_BYTES]);
    expect(res.slots.left?.format?.id).toBe("text.typescript");
    expect(res.resolvedView).toBe("text");
    expect(elapsedMs).toBeLessThan(perfBudget(100));
  });

  it("delegates session creation to @/lib/views and honors format/view overrides", async () => {
    const { registry } = await makeTestRegistry({
      "a.csv": "k,v\na,1\n",
      "b.csv": "k,v\na,2\n",
    });

    const autoReq: CompareRequest = {
      mode: "files",
      left: pathToInputRef("memory://a.csv"),
      right: pathToInputRef("memory://b.csv"),
    };
    const autoVal = await validateCompareRequest(autoReq, { registry });
    expect(autoVal.resolvedFormat?.id).toBe("table.csv");
    expect(autoVal.resolvedView).toBe("table");
    const tableDesc = buildSessionFromRequest(autoReq, autoVal);
    expect(tableDesc.view).toBe("table");

    const overrideReq: CompareRequest = {
      ...autoReq,
      formatId: "text.plain",
      rules: { whitespace: "ignore-all", case: "insensitive" },
    };
    const overrideVal = await validateCompareRequest(overrideReq, { registry });
    expect(overrideVal.resolvedFormat?.id).toBe("text.plain");
    expect(overrideVal.resolvedView).toBe("text");
    const textDesc = buildSessionFromRequest(overrideReq, overrideVal);
    expect(textDesc.view).toBe("text");
    expect(textDesc.rules?.whitespace).toBe("ignore-all");
    expect(textDesc.rules?.case).toBe("insensitive");
  });
});

describe("Mode switching, swap, recent paths, suggestions, deep links, and commands", () => {
  it("switches modes preserving compatible paths and clearing incompatible ones with a note", () => {
    const baseReq: CompareRequest = {
      mode: "files",
      left: pathToInputRef("memory://dirA"),
      right: pathToInputRef("memory://fileB.ts"),
      formatId: "text.typescript",
    };
    const switched = switchCompareMode(baseReq, "folders", {
      left: "folder",
      right: "file",
    });
    expect(switched.request.mode).toBe("folders");
    expect(switched.request.left).toEqual(baseReq.left);
    expect(switched.request.right).toBeNull();
    expect(switched.request.formatId).toBeUndefined();
    expect(switched.clearedCount).toBe(1);
    expect(switched.note).toContain("Cleared 1 incompatible");
  });

  it("swaps left/right and base/left while preserving rules and format", () => {
    const req: CompareRequest = {
      mode: "merge",
      left: pathToInputRef("memory://l.ts"),
      base: pathToInputRef("memory://b.ts"),
      right: pathToInputRef("memory://r.ts"),
      formatId: "text.typescript",
      rules: { case: "insensitive" },
    };
    const swapped = swapRequestSides(req);
    expect(inputRefToPath(swapped.left)).toBe("memory://r.ts");
    expect(inputRefToPath(swapped.right)).toBe("memory://l.ts");
    expect(inputRefToPath(swapped.base)).toBe("memory://b.ts");
    expect(swapped.formatId).toBe("text.typescript");
    expect(swapped.rules?.case).toBe("insensitive");

    const swappedBase = swapRequestBaseWithLeft(req);
    expect(inputRefToPath(swappedBase.left)).toBe("memory://b.ts");
    expect(inputRefToPath(swappedBase.base)).toBe("memory://l.ts");
  });

  it("caps recent paths at 10, dedupes by canonical path, filters locale-aware, and strips unsafe properties", () => {
    let map: RecentPathsMap = {};
    for (let i = 0; i < 12; i++) {
      map = recordRecentPathInMap(map, "files", "left", {
        path: `memory://proj/file-${i}.ts`,
        displayName: `file-${i}.ts`,
        kind: "file",
        updatedAt: 1000 + i,
      });
    }
    const list = getRecentPaths(map, "files", "left");
    expect(list).toHaveLength(MAX_RECENT_PATHS_PER_SLOT);
    expect(list[0].displayName).toBe("file-11.ts");

    // Dedupe bump to top
    map = recordRecentPathInMap(map, "files", "left", {
      path: "memory://proj/file-5.ts",
      displayName: "file-5.ts",
      updatedAt: 5000,
    });
    expect(getRecentPaths(map, "files", "left")[0].displayName).toBe("file-5.ts");
    expect(getRecentPaths(map, "files", "left")).toHaveLength(MAX_RECENT_PATHS_PER_SLOT);

    // Filter ranks basename prefix before path segment match
    const filtered = filterRecentPaths(getRecentPaths(map, "files", "left"), "FILE-5");
    expect(filtered[0].displayName).toBe("file-5.ts");

    // Sanitize strips any injected file contents, handles, or hashes
    const dirty = {
      "files:left": [
        {
          path: "memory://a.ts",
          displayName: "a.ts",
          updatedAt: 100,
          content: "SECRET",
          hash: "deadbeef",
          handle: { kind: "file" },
        },
        { path: "memory://a.ts", displayName: "dup", updatedAt: 90 },
      ],
      "invalid:slot": [{ path: "x" }],
    };
    const clean = sanitizeRecentPathsMap(dirty);
    expect(Object.keys(clean)).toEqual(["files:left"]);
    expect(clean["files:left"]).toHaveLength(1);
    expect(Object.keys(clean["files:left"]![0]).sort()).toEqual(["displayName", "path", "updatedAt"]);

    // Clear per slot or globally
    expect(getRecentPaths(clearRecentPathsInMap(map, "files", "left"), "files", "left")).toHaveLength(0);
    expect(clearRecentPathsInMap(map)).toEqual({});
  });

  it("suggests counterpart from the same folder with matching extension", async () => {
    const { registry } = await makeTestRegistry({
      "src/app.ts": "left",
      "src/app.backup.ts": "right",
      "src/readme.md": "doc",
    });

    const sug = await suggestCounterpartPath("memory://src/app.ts", {
      expectedKind: "file",
      registry,
    });
    expect(sug).toEqual({
      path: "memory://src/app.backup.ts",
      displayName: "app.backup.ts",
      reason: "Same folder",
    });
  });

  it("parses valid twincraft://compare deep links and rejects invalid or control-char URLs", () => {
    const parsed = parseCompareDeepLink(
      "twincraft://compare?left=memory%3A%2F%2Fa.ts&right=memory%3A%2F%2Fb.ts&format=text.typescript&openIn=tab"
    );
    expect(parsed).toMatchObject({
      mode: "files",
      formatId: "text.typescript",
      openIn: "tab",
    });
    expect(inputRefToPath(parsed?.left)).toBe("memory://a.ts");

    const mergeLink = parseCompareDeepLink(
      "twincraft://compare?left=memory%3A%2F%2Fl.ts&base=memory%3A%2F%2Fb.ts&right=memory%3A%2F%2Fr.ts"
    );
    expect(mergeLink?.mode).toBe("merge");

    expect(parseCompareDeepLink("https://example.com/compare?left=a")).toBeNull();
    expect(parseCompareDeepLink("twincraft://compare?left=bad%00path")).toBeNull();
  });

  it("declares and dispatches typed launcher commands", () => {
    expect(LAUNCHER_COMMAND_DESCRIPTORS.map((c) => c.id)).toContain("compare.new");
    expect(LAUNCHER_COMMAND_DESCRIPTORS.map((c) => c.id)).toContain("fileInfo.inspect");

    const openCompare = vi.fn();
    const swapSides = vi.fn();
    const openFileInfo = vi.fn();

    executeLauncherCommand("compare.folders", { openCompare, swapSides, openFileInfo });
    executeLauncherCommand("compare.swapSides", { openCompare, swapSides, openFileInfo });
    executeLauncherCommand("fileInfo.inspect", { openCompare, swapSides, openFileInfo });

    expect(openCompare).toHaveBeenCalledWith("folders");
    expect(swapSides).toHaveBeenCalledTimes(1);
    expect(openFileInfo).toHaveBeenCalledTimes(1);
  });
});
