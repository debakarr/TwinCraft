import { describe, expect, it } from "vitest";
import { createTwoFilesPatch } from "diff";
import { DefaultProviderRegistry, MemoryProvider, readStreamText } from "@/lib/fs";
import { SessionLockedError } from "@/lib/sessions/lock";
import {
  applyPatchFile,
  buildSideBySideHunkRows,
  buildUnifiedDiffPreview,
  commitPatchPlan,
  defaultStrip,
  formatHunk,
  parsePatch,
  PatchApplyError,
  patchStats,
  planPatchApply,
  resolvePatchPath,
  unquotePath,
  verifyPathWithinRoot,
} from "../index";
import { perfBudget } from "@/test/perfBudget";

const enc = (s: string) => new TextEncoder().encode(s);

async function seedMemory(
  files: Record<string, string>,
  opts?: { symlinks?: Record<string, string>; rootPrefix?: string }
) {
  const provider = new MemoryProvider({ id: "memory", scheme: "memory" });
  const registry = new DefaultProviderRegistry();
  registry.register(provider);
  const prefix = opts?.rootPrefix ?? "repo";
  await provider.mkdir(`memory://${prefix}`, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = `memory://${prefix}/${rel}`;
    const slash = full.lastIndexOf("/");
    if (slash > "memory://".length) {
      await provider.mkdir(full.slice(0, slash), { recursive: true });
    }
    await provider.write(full, enc(content));
  }
  if (opts?.symlinks) {
    for (const [rel, target] of Object.entries(opts.symlinks)) {
      provider.addSymlink(`memory://${prefix}/${rel}`, target);
    }
  }
  return { provider, registry, root: `memory://${prefix}` };
}

async function readMemText(provider: MemoryProvider, path: string): Promise<string> {
  return readStreamText(await provider.read(path));
}

describe("patch parser (src/lib/patch/parse.ts)", () => {
  it("parses multi-file git diff with new, deleted, rename, modes, and index headers", () => {
    const raw = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,3 +1,4 @@ export function main()",
      " line1",
      "-line2",
      "+line2-updated",
      "+line2-extra",
      " line3",
      "diff --git a/added.txt b/added.txt",
      "new file mode 100644",
      "index 0000000..abcdef1",
      "--- /dev/null",
      "+++ b/added.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "diff --git a/removed.txt b/removed.txt",
      "deleted file mode 100644",
      "--- a/removed.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-bye",
      "-now",
      "diff --git a/old name.txt b/new name.txt",
      "similarity index 95%",
      "rename from old name.txt",
      "rename to new name.txt",
      "--- a/old name.txt",
      "+++ b/new name.txt",
      "@@ -1 +1 @@",
      "-alpha",
      "+beta",
      "",
    ].join("\n");

    const set = parsePatch(raw);
    expect(set.errors).toEqual([]);
    expect(set.files).toHaveLength(4);

    expect(set.files[0].oldPath).toBe("a/src/app.ts");
    expect(set.files[0].newPath).toBe("b/src/app.ts");
    expect(set.files[0].meta.index).toBe("1111111..2222222");
    expect(set.files[0].meta.newMode).toBe("100644");
    expect(set.files[0].hunks[0].heading).toBe("export function main()");

    expect(set.files[1].meta.isNew).toBe(true);
    expect(set.files[1].oldPath).toBeNull();
    expect(set.files[1].newPath).toBe("b/added.txt");

    expect(set.files[2].meta.isDeleted).toBe(true);
    expect(set.files[2].oldPath).toBe("a/removed.txt");
    expect(set.files[2].newPath).toBeNull();

    expect(set.files[3].meta.isRename).toBe(true);
    expect(set.files[3].meta.similarity).toBe(95);
    expect(set.files[3].oldPath).toBe("a/old name.txt");
    expect(set.files[3].newPath).toBe("b/new name.txt");

    expect(patchStats(set)).toEqual({ files: 4, hunks: 4, added: 5, removed: 4 });
    expect(defaultStrip(set)).toBe(1);
  });

  it("handles spaces in paths, C-quoted paths with UTF-8 octal escapes, and timestamps", () => {
    expect(unquotePath('"a/caf\\303\\251 file.txt"')).toBe("a/café file.txt");

    const raw = [
      'diff --git "a/dir with space/caf\\303\\251.txt" "b/dir with space/caf\\303\\251.txt"',
      '--- "a/dir with space/caf\\303\\251.txt"\t2026-01-01 00:00:00 +0000',
      '+++ "b/dir with space/caf\\303\\251.txt"\t2026-01-02 00:00:00 +0000',
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");

    const set = parsePatch(raw);
    expect(set.errors).toEqual([]);
    expect(set.files).toHaveLength(1);
    expect(set.files[0].oldPath).toBe("a/dir with space/café.txt");
    expect(set.files[0].newPath).toBe("b/dir with space/café.txt");
  });

  it("detects binary patches (both git binary and Binary files differ) and refuses them with clear message", () => {
    const raw = [
      "diff --git a/logo.png b/logo.png",
      "index 123..456 100644",
      "Binary files a/logo.png and b/logo.png differ",
      "diff --git a/bin.dat b/bin.dat",
      "GIT binary patch",
      "literal 4",
      "LcmZQzU|<0R00031",
      "",
      "Binary files a/solo.bin and b/solo.bin differ",
    ].join("\n");

    const set = parsePatch(raw);
    expect(set.files).toHaveLength(3);
    for (const f of set.files) {
      expect(f.meta.isBinary).toBe(true);
      expect(f.errors.some((e) => /binary/i.test(e.message))).toBe(true);
    }
  });

  it("records diagnostics for malformed hunk counts while preserving the hunk for display", () => {
    const raw = [
      "--- a/bad.txt",
      "+++ b/bad.txt",
      "@@ -1,5 +1,5 @@",
      " one",
      "-two",
      "+TWO",
      "",
    ].join("\n");

    const set = parsePatch(raw);
    expect(set.files).toHaveLength(1);
    expect(set.files[0].hunks).toHaveLength(1);
    expect(set.files[0].hunks[0].lines).toHaveLength(3);
    expect(set.files[0].errors).toHaveLength(1);
    expect(set.files[0].errors[0].message).toContain("-5 +5");
    expect(set.files[0].errors[0].message).toContain("-2 +2");
  });

  it("detects context diffs and NUL bytes with clear diagnostics", () => {
    const ctx = "*** a.txt\t2026-01-01\n--- b.txt\t2026-01-01\n***************\n*** 1 ****\n! old\n";
    const ctxSet = parsePatch(ctx);
    expect(ctxSet.errors.some((e) => /context diff/i.test(e.message))).toBe(true);

    const nulSet = parsePatch("--- a.txt\n+++ b.txt\n@@ -1 +1 @@\n-a\0b\n+c\n");
    expect(nulSet.files).toHaveLength(0);
    expect(nulSet.errors.some((e) => /NUL/i.test(e.message))).toBe(true);
  });

  it("preserves no-newline markers and does not swallow git format-patch -- signatures", () => {
    const raw = [
      "--- a/eof.txt",
      "+++ b/eof.txt",
      "@@ -1,2 +1,2 @@",
      " line1",
      "-line2",
      "\\ No newline at end of file",
      "+line2-new",
      "\\ No newline at end of file",
      "-- ",
      "2.45.0",
      "",
    ].join("\n");

    const set = parsePatch(raw);
    expect(set.files).toHaveLength(1);
    expect(set.files[0].errors).toEqual([]);
    expect(set.files[0].hunks[0].oldNoNewline).toBe(true);
    expect(set.files[0].hunks[0].newNoNewline).toBe(true);
    expect(set.files[0].hunks[0].lines).toHaveLength(3);
  });
});

describe("path resolution & security (src/lib/patch/paths.ts)", () => {
  it("strips components 0-3 and rejects traversal, absolute, drive, UNC, and NUL paths", () => {
    expect(resolvePatchPath("a/src/index.ts", 1)).toEqual({ ok: true, path: "src/index.ts" });
    expect(resolvePatchPath("a/b/c/file.ts", 3)).toEqual({ ok: true, path: "file.ts" });
    expect(resolvePatchPath("src/index.ts", 0)).toEqual({ ok: true, path: "src/index.ts" });

    const bad = [
      "../../etc/passwd",
      "a/../../etc/passwd",
      "a/b/../../../etc/passwd",
      "/etc/passwd",
      "\\Windows\\System32\\cmd.exe",
      "C:\\Windows\\win.ini",
      "a/C:evil.txt",
      "//server/share/file.txt",
      "a/foo\0bar.txt",
      "",
      null,
    ];
    for (const p of bad) {
      expect(resolvePatchPath(p, 1).ok, `expected "${String(p)}" to be refused`).toBe(false);
      expect(resolvePatchPath(p, 0).ok, `expected "${String(p)}" at p0 to be refused`).toBe(false);
    }
  });
});

describe("apply engine (src/lib/patch/apply.ts)", () => {
  it("applies exact, offset +3, whitespace fuzz (preserving target context), already-applied, and rejects", () => {
    const patchText = [
      "--- a/demo.txt",
      "+++ b/demo.txt",
      "@@ -2,3 +2,3 @@",
      " ctx1",
      "-oldVal",
      "+newVal",
      " ctx2",
      "",
    ].join("\n");
    const file = parsePatch(patchText).files[0];

    // 1. Exact
    const exact = applyPatchFile("head\nctx1\noldVal\nctx2\ntail\n", file);
    expect(exact.hunks[0].status).toBe("applied");
    expect(exact.hunks[0].offset).toBe(0);
    expect(exact.content).toBe("head\nctx1\nnewVal\nctx2\ntail\n");

    // 2. Offset +3
    const shifted = applyPatchFile("p1\np2\np3\nhead\nctx1\noldVal\nctx2\ntail\n", file);
    expect(shifted.hunks[0].status).toBe("offset");
    expect(shifted.hunks[0].offset).toBe(3);
    expect(shifted.hunks[0].appliedAt).toBe(5);
    expect(shifted.content).toBe("p1\np2\np3\nhead\nctx1\nnewVal\nctx2\ntail\n");

    // 3. Out of offset window -> rejected with valid .rej
    const outOfRange = applyPatchFile("p1\np2\np3\nhead\nctx1\noldVal\nctx2\ntail\n", file, { offset: 1 });
    expect(outOfRange.hunks[0].status).toBe("rejected");
    expect(outOfRange.rejects).not.toBeNull();
    expect(outOfRange.rejects!.text).toContain("Hunk #1 FAILED");
    const reparsedRej = parsePatch(outOfRange.rejects!.text);
    expect(reparsedRej.files).toHaveLength(1);
    expect(reparsedRej.files[0].hunks).toHaveLength(1);

    // 4. Whitespace fuzz: matches indented context but NEVER alters target context lines
    const fuzzed = applyPatchFile("head\n  ctx1  \noldVal\n\tctx2\ntail\n", file, { fuzzWhitespace: true });
    expect(fuzzed.hunks[0].status).toBe("applied");
    expect(fuzzed.hunks[0].fuzz).toBe(1);
    expect(fuzzed.content).toBe("head\n  ctx1  \nnewVal\n\tctx2\ntail\n");

    // 5. Already applied: detected without duplicating
    const again = applyPatchFile(exact.content, file);
    expect(again.hunks[0].status).toBe("already-applied");
    expect(again.content).toBe(exact.content);
  });

  it("rejects ambiguous matches rather than guessing", () => {
    const patch = parsePatch(
      ["--- a/dup.txt", "+++ b/dup.txt", "@@ -5,3 +5,3 @@", " a", "-b", "+B", " c", ""].join("\n")
    ).files[0];

    // Two identical blocks equidistant from expected line 5 (at line 2 and line 8, distance 3 each)
    const target = ["x0", "a", "b", "c", "m1", "m2", "m3", "a", "b", "c", "end", ""].join("\n");
    const res = applyPatchFile(target, patch, { offset: 10 });
    expect(res.hunks[0].status).toBe("rejected");
    expect(res.hunks[0].reason).toMatch(/ambiguous/i);
    expect(res.content).toBe(target);
  });

  it("handles offset near BOF/EOF and pure-append already-applied without double-applying", () => {
    const appendPatch = parsePatch(
      ["--- a/list.txt", "+++ b/list.txt", "@@ -2,2 +2,3 @@", " b", " c", "+d", ""].join("\n")
    ).files[0];
    const applied = applyPatchFile("a\nb\nc\n", appendPatch);
    expect(applied.content).toBe("a\nb\nc\nd\n");

    // Re-applying pure append detects already-applied instead of appending d twice
    const reapplied = applyPatchFile(applied.content, appendPatch);
    expect(reapplied.hunks[0].status).toBe("already-applied");
    expect(reapplied.content).toBe("a\nb\nc\nd\n");

    // Reverse cleanly removes d
    const reversed = applyPatchFile(applied.content, appendPatch, { reverse: true });
    expect(reversed.hunks[0].status).toBe("applied");
    expect(reversed.content).toBe("a\nb\nc\n");

    // Offset near line 1 (prepend lines before BOF-changed hunk)
    const bofPatch = parsePatch(
      ["--- a/top.txt", "+++ b/top.txt", "@@ -1,3 +1,3 @@", "-first", "+FIRST", " second", " third", ""].join("\n")
    ).files[0];
    const withPreamble = applyPatchFile("banner1\nbanner2\nfirst\nsecond\nthird\n", bofPatch);
    expect(withPreamble.hunks[0].status).toBe("offset");
    expect(withPreamble.hunks[0].offset).toBe(2);
    expect(withPreamble.content).toBe("banner1\nbanner2\nFIRST\nsecond\nthird\n");
  });

  it("preserves CRLF without mixed line endings and round-trips reverse apply", () => {
    const orig = "alpha\r\nbeta\r\ngamma\r\ndelta\r\n";
    const patch = parsePatch(
      ["--- a/win.txt", "+++ b/win.txt", "@@ -1,4 +1,5 @@", " alpha", "-beta", "+BETA", "+inserted", " gamma", " delta", ""].join("\n")
    ).files[0];

    const forward = applyPatchFile(orig, patch);
    expect(forward.hunks[0].status).toBe("applied");
    expect(forward.content).toBe("alpha\r\nBETA\r\ninserted\r\ngamma\r\ndelta\r\n");
    // No bare LF anywhere
    expect(forward.content.replace(/\r\n/g, "")).not.toContain("\n");

    const back = applyPatchFile(forward.content, patch, { reverse: true });
    expect(back.hunks[0].status).toBe("applied");
    expect(back.content).toBe(orig);
  });

  it("leaves whole file untouched when keepGoing is false and any hunk fails", () => {
    const patch = parsePatch(
      [
        "--- a/two.txt",
        "+++ b/two.txt",
        "@@ -1,3 +1,3 @@",
        " l1",
        "-l2",
        "+L2",
        " l3",
        "@@ -6,3 +6,3 @@",
        " l6",
        "-MISSING",
        "+REPLACED",
        " l8",
        "",
      ].join("\n")
    ).files[0];
    const orig = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n";
    const res = applyPatchFile(orig, patch, { keepGoing: false });
    expect(res.content).toBe(orig);
    expect(res.stats.applied).toBe(0);
    expect(res.stats.rejected).toBe(2);
    expect(res.rejects).not.toBeNull();
  });

  it("property: apply(patch, orig) -> modified and reverse(apply) === orig for 40 generated patches", () => {
    // Deterministic xorshift32 PRNG
    let seed = 0x1337c0de;
    const rand = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const randInt = (max: number) => Math.floor(rand() * max);

    for (let trial = 0; trial < 40; trial++) {
      const eol = trial % 3 === 0 ? "\r\n" : "\n";
      const trailing = trial % 5 !== 0;
      const lineCount = 5 + randInt(30);
      const origLines: string[] = [];
      for (let i = 0; i < lineCount; i++) {
        origLines.push(`line_${trial}_${i}_${randInt(1000)}`);
      }
      const modLines = origLines.slice();
      const edits = 1 + randInt(4);
      for (let e = 0; e < edits; e++) {
        const idx = randInt(Math.max(1, modLines.length));
        const op = randInt(3);
        if (op === 0 && modLines.length > 0) {
          modLines[idx] = `edited_${trial}_${e}_${randInt(1000)}`;
        } else if (op === 1) {
          modLines.splice(idx, 0, `added_${trial}_${e}`);
        } else if (modLines.length > 1) {
          modLines.splice(idx, 1);
        }
      }
      const orig = origLines.join(eol) + (trailing ? eol : "");
      const mod = modLines.join(eol) + (trailing ? eol : "");
      if (orig === mod) continue;

      const unified = createTwoFilesPatch(
        "a/file.txt",
        "b/file.txt",
        orig.replace(/\r\n/g, "\n"),
        mod.replace(/\r\n/g, "\n")
      );
      const parsed = parsePatch(unified);
      expect(parsed.errors).toEqual([]);
      expect(parsed.files).toHaveLength(1);

      const fwd = applyPatchFile(orig, parsed.files[0]);
      expect(fwd.stats.rejected, `trial ${trial} forward`).toBe(0);
      expect(fwd.content, `trial ${trial} forward content`).toBe(mod);

      const rev = applyPatchFile(fwd.content, parsed.files[0], { reverse: true });
      expect(rev.stats.rejected, `trial ${trial} reverse`).toBe(0);
      expect(rev.content, `trial ${trial} reverse content`).toBe(orig);
    }
  });
});

describe("side-by-side layout & unified preview (src/lib/patch/sideBySide.ts)", () => {
  it("pairs modifications with inline diffs and collapses long unchanged context", () => {
    const raw = [
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,9 +1,9 @@",
      " c1",
      " c2",
      " c3",
      " c4",
      " c5",
      " c6",
      " c7",
      "-const x = 1;",
      "+const x = 2;",
      " c8",
      "",
    ].join("\n");
    const hunk = parsePatch(raw).files[0].hunks[0];
    const rows = buildSideBySideHunkRows(hunk, { collapseThreshold: 6, keepContext: 2 });
    const collapsed = rows.find((r) => r.kind === "collapsed");
    expect(collapsed).toBeDefined();
    expect(collapsed?.kind === "collapsed" && collapsed.count).toBe(3);

    const modRow = rows.find((r) => r.kind === "line" && r.change === "modify");
    expect(modRow?.kind === "line" && (modRow.inlineDiffs?.length ?? 0)).toBeGreaterThan(0);

    const diffStr = buildUnifiedDiffPreview("f.ts", "f.ts", "a\n", "b\n");
    expect(diffStr).toContain("-a");
    expect(diffStr).toContain("+b");
    expect(formatHunk(hunk)).toContain("@@ -1,9 +1,9 @@");
  });
});

describe("provider-backed planner & atomic executor (src/lib/patch/executor.ts)", () => {
  it("previews and commits modify, create (with confirm), delete (with confirm), and rename (opt-in)", async () => {
    const { provider, registry, root } = await seedMemory({
      "src/app.ts": "line1\nold\nline3\n",
      "obsolete.txt": "remove me\n",
      "old.txt": "keep me\n",
    });

    const patch = parsePatch(
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,3 +1,3 @@",
        " line1",
        "-old",
        "+new",
        " line3",
        "diff --git a/sub/created.txt b/sub/created.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/sub/created.txt",
        "@@ -0,0 +1,1 @@",
        "+fresh",
        "diff --git a/obsolete.txt b/obsolete.txt",
        "deleted file mode 100644",
        "--- a/obsolete.txt",
        "+++ /dev/null",
        "@@ -1,1 +0,0 @@",
        "-remove me",
        "diff --git a/old.txt b/moved.txt",
        "similarity index 100%",
        "rename from old.txt",
        "rename to moved.txt",
        "",
      ].join("\n")
    );

    // Default: renames are NOT applied
    const planNoRename = await planPatchApply(patch, root, { strip: 1 }, registry);
    expect(planNoRename.files[3].status).toBe("rename-not-applied");
    expect(planNoRename.requiresCreateConfirm).toBe(true);
    expect(planNoRename.requiresDeleteConfirm).toBe(true);

    // Missing confirmation -> refused before writing anything
    await expect(commitPatchPlan(planNoRename, {}, registry)).rejects.toThrow(PatchApplyError);
    expect(await readMemText(provider, `${root}/src/app.ts`)).toBe("line1\nold\nline3\n");

    // Opt in to renames + confirm create & delete -> commits cleanly
    const planWithRename = await planPatchApply(patch, root, { strip: 1, applyRenames: true }, registry);
    expect(planWithRename.files[3].status).toBe("clean");

    const summary = await commitPatchPlan(
      planWithRename,
      { confirmCreate: true, confirmDelete: true },
      registry
    );
    expect(summary.appliedFiles).toEqual(["src/app.ts"]);
    expect(summary.createdFiles).toEqual(["sub/created.txt"]);
    expect(summary.deletedFiles).toEqual(["obsolete.txt"]);
    expect(summary.renamedFiles).toEqual([{ from: "old.txt", to: "moved.txt" }]);

    expect(await readMemText(provider, `${root}/src/app.ts`)).toBe("line1\nnew\nline3\n");
    expect(await readMemText(provider, `${root}/sub/created.txt`)).toBe("fresh\n");
    expect(await readMemText(provider, `${root}/moved.txt`)).toBe("keep me\n");
    await expect(provider.stat(`${root}/obsolete.txt`)).rejects.toThrow();
    await expect(provider.stat(`${root}/old.txt`)).rejects.toThrow();

    // Re-running plan after commit reports already-applied for every file
    const replan = await planPatchApply(patch, root, { strip: 1, applyRenames: true }, registry);
    expect(replan.files.every((f) => f.status === "already-applied")).toBe(true);
  });

  it("enforces session lock and refuses apply when target changes after preview", async () => {
    const { provider, registry, root } = await seedMemory({ "a.txt": "one\ntwo\nthree\n" });
    const patch = parsePatch(
      ["--- a/a.txt", "+++ b/a.txt", "@@ -1,3 +1,3 @@", " one", "-two", "+TWO", " three", ""].join("\n")
    );
    const plan = await planPatchApply(patch, root, { strip: 1 }, registry);

    // Locked session refused
    await expect(commitPatchPlan(plan, { locked: true }, registry)).rejects.toThrow(SessionLockedError);

    // Modify target after preview -> refused with TARGET_CHANGED
    await provider.write(`${root}/a.txt`, enc("one\ntwo\nthree\nEXTRA\n"));
    await expect(commitPatchPlan(plan, {}, registry)).rejects.toMatchObject({ code: "TARGET_CHANGED" });
    expect(await readMemText(provider, `${root}/a.txt`)).toBe("one\ntwo\nthree\nEXTRA\n");
  });

  it("blocks symlink escapes outside both provider root and selected target subdirectory", async () => {
    const { provider, registry } = await seedMemory(
      {
        "secret.txt": "top-secret\n",
        "project/ok.txt": "hello\n",
      },
      {
        rootPrefix: "workspace",
        symlinks: {
          "project/escape-provider.txt": "../../../../etc/passwd",
          "project/escape-subdir.txt": "../secret.txt",
          "project/escape-dir": "..",
        },
      }
    );
    const subRoot = "memory://workspace/project";

    expect((await verifyPathWithinRoot(subRoot, "escape-provider.txt", registry)).ok).toBe(false);
    expect((await verifyPathWithinRoot(subRoot, "escape-subdir.txt", registry)).ok).toBe(false);
    expect((await verifyPathWithinRoot(subRoot, "escape-dir/secret.txt", registry)).ok).toBe(false);
    expect((await verifyPathWithinRoot(subRoot, "ok.txt", registry)).ok).toBe(true);

    const malicious = parsePatch(
      [
        "--- a/escape-subdir.txt",
        "+++ b/escape-subdir.txt",
        "@@ -1 +1 @@",
        "-top-secret",
        "+pwned",
        "",
      ].join("\n")
    );
    const plan = await planPatchApply(malicious, subRoot, { strip: 1 }, registry);
    expect(plan.files[0].status).toBe("security-error");
    expect(plan.files[0].willMutate).toBe(false);
    // Secret outside target root remains untouched
    expect(await readMemText(provider, "memory://workspace/secret.txt")).toBe("top-secret\n");
  });

  it("rolls back all prior writes if a later file fails mid-batch (no half-applied files)", async () => {
    const { provider, registry, root } = await seedMemory({
      "first.txt": "a\nb\nc\n",
      "second.txt": "x\ny\nz\n",
    });

    const patch = parsePatch(
      [
        "--- a/first.txt",
        "+++ b/first.txt",
        "@@ -1,3 +1,3 @@",
        " a",
        "-b",
        "+B",
        " c",
        "--- a/second.txt",
        "+++ b/second.txt",
        "@@ -1,3 +1,3 @@",
        " x",
        "-y",
        "+Y",
        " z",
        "",
      ].join("\n")
    );

    const plan = await planPatchApply(patch, root, { strip: 1 }, registry);
    provider.addFault({ op: "write", match: "repo/second.txt", errorCode: "EIO", message: "disk full" });

    await expect(commitPatchPlan(plan, {}, registry)).rejects.toMatchObject({ code: "APPLY_FAILED" });
    // first.txt was rolled back to its original bytes!
    expect(await readMemText(provider, `${root}/first.txt`)).toBe("a\nb\nc\n");
    expect(await readMemText(provider, `${root}/second.txt`)).toBe("x\ny\nz\n");
  });

  it("meets performance budget on 100-file patch and 100k-line target (< 500 ms)", () => {
    // 1. 100-file multi-file patch parse
    const parts: string[] = [];
    for (let i = 0; i < 100; i++) {
      parts.push(
        `diff --git a/dir/file_${i}.ts b/dir/file_${i}.ts`,
        `--- a/dir/file_${i}.ts`,
        `+++ b/dir/file_${i}.ts`,
        `@@ -1,3 +1,3 @@`,
        ` line1`,
        `-old_${i}`,
        `+new_${i}`,
        ` line3`
      );
    }
    const bigPatchText = parts.join("\n") + "\n";

    // 2. 100k-line target file apply with offset search
    const lines = new Array<string>(100_000);
    for (let i = 0; i < 100_000; i++) lines[i] = `const row_${i} = ${i};`;
    const bigTarget = lines.join("\n") + "\n";
    const bigTargetPatch = parsePatch(
      [
        "--- a/huge.ts",
        "+++ b/huge.ts",
        "@@ -50000,3 +50000,3 @@",
        " const row_50002 = 50002;",
        "-const row_50003 = 50003;",
        "+const row_50003 = 99999;",
        " const row_50004 = 50004;",
        "",
      ].join("\n")
    ).files[0];

    const t0 = performance.now();
    const parsed = parsePatch(bigPatchText);
    const applied = applyPatchFile(bigTarget, bigTargetPatch, { offset: 50 });
    const elapsed = performance.now() - t0;

    expect(parsed.files).toHaveLength(100);
    expect(applied.hunks[0].status).toBe("offset");
    expect(applied.hunks[0].offset).toBe(3);
    expect(elapsed).toBeLessThan(perfBudget(500));
  });
});
