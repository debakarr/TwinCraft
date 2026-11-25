/**
 * Unified diff / git patch parser (issue #14). Pure TypeScript: no DOM, no
 * filesystem, no shelling out to `patch`/`git`, so the future CLI can reuse it.
 */

export interface PatchDiagnostic {
  severity: "error" | "warning";
  message: string;
  /** 1-based line in the patch text, when known. */
  line?: number;
}

export type PatchLineKind = "context" | "add" | "remove";

export interface PatchLine {
  kind: PatchLineKind;
  /** Line text without its line terminator. */
  text: string;
}

export interface PatchHunk {
  oldStart: number; // 1-based
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Context/added/removed lines in file order. */
  lines: PatchLine[];
  /** `\ No newline at end of file` markers. */
  oldNoNewline?: boolean;
  newNoNewline?: boolean;
  /** Section heading after `@@ ... @@`. */
  heading?: string;
}

export interface PatchFileMeta {
  isNew?: boolean;
  isDeleted?: boolean;
  isRename?: boolean;
  isCopy?: boolean;
  isBinary?: boolean;
  oldMode?: string;
  newMode?: string;
  index?: string;
  similarity?: number;
}

export interface PatchFile {
  /** Path as written in the patch (including `a/` prefix); `null` for `/dev/null`. */
  oldPath: string | null;
  newPath: string | null;
  meta: PatchFileMeta;
  hunks: PatchHunk[];
  /** True when the patch lines of this file use CRLF terminators. */
  crlf: boolean;
  /** Parse diagnostics, e.g. malformed hunk counts. */
  errors: PatchDiagnostic[];
}

export interface PatchSet {
  files: PatchFile[];
  errors: PatchDiagnostic[];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$/;
const TIMESTAMP_RE = /\s+\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:\s*(?:Z|[+-]\d\d:?\d\d))?\s*$/;
const BINARY_FILES_RE = /^Binary files (.+) and (.+) differ$/;

/** Decode a C-style quoted git path (`"a b\t\303\251.txt"`). Returns `null` when not quoted. */
export function unquotePath(raw: string): string | null {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return null;
  const bytes: number[] = [];
  const enc = new TextEncoder();
  const body = raw.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") {
      bytes.push(...enc.encode(ch));
      continue;
    }
    const next = body[++i];
    if (next === undefined) break;
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (oct.length < 3 && /[0-7]/.test(body[i + 1] ?? "")) oct += body[++i];
      bytes.push(parseInt(oct, 8) & 0xff);
      continue;
    }
    const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
    bytes.push(...enc.encode(map[next] ?? next));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function extractLeadingQuoted(raw: string): string | null {
  if (!raw.startsWith('"')) return null;
  let i = 1;
  while (i < raw.length) {
    if (raw[i] === "\\") {
      i += 2;
      continue;
    }
    if (raw[i] === '"') return raw.slice(0, i + 1);
    i++;
  }
  return null;
}

function cleanHeaderPath(raw: string): string | null {
  const leadQuoted = extractLeadingQuoted(raw);
  if (leadQuoted !== null) {
    const unq = unquotePath(leadQuoted);
    if (unq !== null) return unq === "/dev/null" ? null : unq;
  }
  let p = raw;
  const tab = p.indexOf("\t");
  if (tab >= 0) p = p.slice(0, tab);
  const unq = unquotePath(p.trimEnd());
  if (unq !== null) return unq === "/dev/null" ? null : unq;
  p = p.replace(TIMESTAMP_RE, "").trimEnd();
  return p === "/dev/null" ? null : p;
}

/** Best-effort split of `diff --git a/x b/y` (paths may contain spaces or quotes). */
function parseGitHeaderPaths(rest: string): [string, string] | null {
  const quoted = rest.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/);
  if (quoted) return [unquotePath(quoted[1]) ?? quoted[1], unquotePath(quoted[2]) ?? quoted[2]];
  const mixed = rest.match(/^("(?:[^"\\]|\\.)*")\s+(\S.*)$/);
  if (mixed) return [unquotePath(mixed[1]) ?? mixed[1], mixed[2]];
  const mixed2 = rest.match(/^(\S+)\s+("(?:[^"\\]|\\.)*")$/);
  if (mixed2) return [mixed2[1], unquotePath(mixed2[2]) ?? mixed2[2]];
  // Unquoted: both halves usually equal after the a/ b/ prefix, so look for a symmetric split.
  for (let i = 1; i < rest.length - 1; i++) {
    if (rest[i] !== " ") continue;
    const a = rest.slice(0, i);
    const b = rest.slice(i + 1);
    if (a.replace(/^a\//, "") === b.replace(/^b\//, "") && /^a\//.test(a) && /^b\//.test(b)) return [a, b];
  }
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") return [rest.slice(0, half), rest.slice(half + 1)];
  const sp = rest.indexOf(" ");
  return sp > 0 ? [rest.slice(0, sp), rest.slice(sp + 1)] : null;
}

function newFile(): PatchFile {
  return { oldPath: null, newPath: null, meta: {}, hunks: [], crlf: false, errors: [] };
}

function isFileHeaderAt(lines: string[], i: number): boolean {
  return lines[i]?.startsWith("--- ") === true && lines[i + 1]?.startsWith("+++ ") === true;
}

function isBoundary(lines: string[], i: number): boolean {
  const l = lines[i];
  return (
    l.startsWith("diff --git ") ||
    l.startsWith("Index: ") ||
    HUNK_RE.test(l) ||
    isFileHeaderAt(lines, i) ||
    BINARY_FILES_RE.test(l)
  );
}

function isPostHunkFooter(l: string): boolean {
  return l === "-- " || l === "---" || l.startsWith("diff ");
}

/** Parse one or more unified diffs (plain or `git diff`) into a `PatchSet`. */
export function parsePatch(text: string): PatchSet {
  const set: PatchSet = { files: [], errors: [] };
  if (text.includes("\0")) {
    set.errors.push({ severity: "error", message: "Patch contains NUL bytes; patches must be text." });
    return set;
  }
  const raw = text.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
  const isCrlfLine: boolean[] = new Array(raw.length);
  let totalCrlf = 0;
  const lines = raw.map((l, idx) => {
    if (l.endsWith("\r")) {
      isCrlfLine[idx] = true;
      totalCrlf++;
      return l.slice(0, -1);
    }
    isCrlfLine[idx] = false;
    return l;
  });
  const globalIsCrlf = lines.length > 0 && totalCrlf * 2 > lines.length;

  let file: PatchFile | null = null;
  let fileStartLine = 0;
  let fileGitPrefixed = false;
  let contextDiffNoted = false;

  const finish = (endLine: number) => {
    if (!file) return;
    if (file.meta.isBinary) {
      file.errors.push({
        severity: "error",
        message: "Binary patch cannot be applied. Use git to apply binary changes.",
      });
    }
    let crlfCount = 0;
    let spanCount = 0;
    for (let k = fileStartLine; k < endLine; k++) {
      spanCount++;
      if (isCrlfLine[k]) crlfCount++;
    }
    file.crlf = spanCount > 0 ? crlfCount * 2 > spanCount : globalIsCrlf;
    set.files.push(file);
    file = null;
    fileGitPrefixed = false;
  };
  const diag = (target: PatchFile | null, severity: PatchDiagnostic["severity"], message: string, line: number) => {
    (target ? target.errors : set.errors).push({ severity, message, line: line + 1 });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      finish(i);
      file = newFile();
      fileStartLine = i;
      const paths = parseGitHeaderPaths(line.slice("diff --git ".length));
      if (paths) {
        [file.oldPath, file.newPath] = paths;
        fileGitPrefixed = /^a\//.test(paths[0]) && /^b\//.test(paths[1]);
      }
      i++;
      continue;
    }

    if (
      file &&
      file.hunks.length === 0 &&
      !isFileHeaderAt(lines, i) &&
      !HUNK_RE.test(line) &&
      !(file.meta.isBinary && BINARY_FILES_RE.test(line))
    ) {
      // Git extended headers.
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^old mode (\d+)/))) file.meta.oldMode = m[1];
      else if ((m = line.match(/^new mode (\d+)/))) file.meta.newMode = m[1];
      else if ((m = line.match(/^deleted file mode (\d+)/))) {
        file.meta.isDeleted = true;
        file.meta.oldMode = m[1];
      } else if ((m = line.match(/^new file mode (\d+)/))) {
        file.meta.isNew = true;
        file.meta.newMode = m[1];
      } else if ((m = line.match(/^(rename|copy) from (.*)$/))) {
        if (m[1] === "rename") file.meta.isRename = true;
        else file.meta.isCopy = true;
        const decoded = unquotePath(m[2]) ?? m[2];
        file.oldPath = fileGitPrefixed ? "a/" + decoded : decoded;
      } else if ((m = line.match(/^(rename|copy) to (.*)$/))) {
        const decoded = unquotePath(m[2]) ?? m[2];
        file.newPath = fileGitPrefixed ? "b/" + decoded : decoded;
      } else if ((m = line.match(/^similarity index (\d+)%/))) file.meta.similarity = Number(m[1]);
      else if ((m = line.match(/^index (\S+?)(?: (\d+))?$/))) {
        file.meta.index = m[1];
        if (m[2]) file.meta.newMode = file.meta.newMode ?? m[2];
      } else if (BINARY_FILES_RE.test(line) || line === "GIT binary patch") {
        file.meta.isBinary = true;
      }
      i++; // unknown header lines and binary payloads are ignored
      continue;
    }

    // Standalone `Binary files ... and ... differ` (without a preceding `diff --git`).
    const binMatch = line.match(BINARY_FILES_RE);
    if (binMatch) {
      finish(i);
      file = newFile();
      fileStartLine = i;
      const oldP = cleanHeaderPath(binMatch[1]);
      const newP = cleanHeaderPath(binMatch[2]);
      file.oldPath = oldP;
      file.newPath = newP;
      file.meta.isBinary = true;
      finish(i + 1);
      i++;
      continue;
    }

    if (isFileHeaderAt(lines, i)) {
      // A new `---`/`+++` pair starts a new file unless it directly follows `diff --git` headers.
      if (!file || file.hunks.length > 0 || file.meta.isBinary) {
        finish(i);
        file = newFile();
        fileStartLine = i;
      }
      const oldP = cleanHeaderPath(lines[i].slice(4));
      const newP = cleanHeaderPath(lines[i + 1].slice(4));
      file.oldPath = oldP;
      file.newPath = newP;
      if (oldP === null) file.meta.isNew = true;
      if (newP === null) file.meta.isDeleted = true;
      i += 2;
      continue;
    }

    if (line.startsWith("*** ") && lines[i + 1]?.startsWith("--- ")) {
      if (!contextDiffNoted) {
        diag(null, "error", "Context diff format (*** / ---) is not supported. Re-create the patch with `diff -u`.", i);
        contextDiffNoted = true;
      }
      i++;
      continue;
    }

    const hm = line.match(HUNK_RE);
    if (hm) {
      if (!file) {
        diag(null, "error", "Hunk found before any file header.", i);
        file = newFile();
        fileStartLine = i;
      }
      const hunk: PatchHunk = {
        oldStart: Number(hm[1]),
        oldCount: hm[2] === undefined ? 1 : Number(hm[2]),
        newStart: Number(hm[3]),
        newCount: hm[4] === undefined ? 1 : Number(hm[4]),
        lines: [],
      };
      if (hm[5]) hunk.heading = hm[5];
      const headerLine = i;
      i++;
      let oldSeen = 0;
      let newSeen = 0;
      const add = (kind: PatchLineKind, t: string) => {
        hunk.lines.push({ kind, text: t });
        if (kind !== "add") oldSeen++;
        if (kind !== "remove") newSeen++;
      };
      while (i < lines.length) {
        const l = lines[i];
        const satisfied = oldSeen >= hunk.oldCount && newSeen >= hunk.newCount;
        if (l.startsWith("\\")) {
          const last = hunk.lines[hunk.lines.length - 1];
          if (last?.kind === "remove") hunk.oldNoNewline = true;
          else if (last?.kind === "add") hunk.newNoNewline = true;
          else if (last) {
            hunk.oldNoNewline = true;
            hunk.newNoNewline = true;
          }
          i++;
          continue;
        }
        if (satisfied) {
          // Header counts are exhausted. Keep reading only when extra hunk body lines follow
          // (so malformed over-long hunks are still diagnosed), but never eat footers/boundaries.
          if (!/^[ +-]/.test(l) || isBoundary(lines, i) || isPostHunkFooter(l)) break;
        } else if (isBoundary(lines, i)) {
          break;
        }
        if (l.startsWith("+")) add("add", l.slice(1));
        else if (l.startsWith("-")) add("remove", l.slice(1));
        else if (l.startsWith(" ")) add("context", l.slice(1));
        else if (l === "") add("context", "");
        else break;
        i++;
      }
      if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) {
        file.errors.push({
          severity: "error",
          message: `Hunk header says -${hunk.oldCount} +${hunk.newCount} but the body has -${oldSeen} +${newSeen} lines.`,
          line: headerLine + 1,
        });
      }
      file.hunks.push(hunk);
      continue;
    }

    i++; // preamble, comments (e.g. `.rej` notes), `Index:` lines, blank separators
  }
  finish(lines.length);

  if (set.files.length === 0 && set.errors.length === 0 && text.trim().length > 0) {
    set.errors.push({ severity: "error", message: "No unified diff content found." });
  }
  return set;
}

/** Count `+`/`-` lines across all files (for headers and summaries). */
export function patchStats(set: PatchSet): { files: number; hunks: number; added: number; removed: number } {
  let hunks = 0;
  let added = 0;
  let removed = 0;
  for (const f of set.files) {
    for (const h of f.hunks) {
      hunks++;
      for (const l of h.lines) {
        if (l.kind === "add") added++;
        else if (l.kind === "remove") removed++;
      }
    }
  }
  return { files: set.files.length, hunks, added, removed };
}

/** Swap old/new so the patch undoes itself. */
export function reversePatchHunk(h: PatchHunk): PatchHunk {
  const out: PatchHunk = {
    oldStart: h.newStart,
    oldCount: h.newCount,
    newStart: h.oldStart,
    newCount: h.oldCount,
    lines: h.lines.map((l) =>
      l.kind === "add" ? { kind: "remove", text: l.text } : l.kind === "remove" ? { kind: "add", text: l.text } : l
    ),
  };
  if (h.heading !== undefined) out.heading = h.heading;
  if (h.newNoNewline) out.oldNoNewline = true;
  if (h.oldNoNewline) out.newNoNewline = true;
  return out;
}

/** Serialize a hunk to unified diff text (LF terminators). */
export function formatHunk(h: PatchHunk): string {
  const old = h.lines.filter((l) => l.kind !== "add").length;
  const neu = h.lines.filter((l) => l.kind !== "remove").length;
  const range = (s: number, c: number) => (c === 1 ? `${s}` : `${s},${c}`);
  const out = [`@@ -${range(h.oldStart, old)} +${range(h.newStart, neu)} @@${h.heading ? " " + h.heading : ""}`];
  let lastOld = -1;
  let lastNew = -1;
  h.lines.forEach((l, idx) => {
    if (l.kind !== "add") lastOld = idx;
    if (l.kind !== "remove") lastNew = idx;
  });
  h.lines.forEach((l, idx) => {
    out.push((l.kind === "add" ? "+" : l.kind === "remove" ? "-" : " ") + l.text);
    const oldMark = h.oldNoNewline && idx === lastOld && l.kind !== "add";
    const newMark = h.newNoNewline && idx === lastNew && l.kind !== "remove";
    if (oldMark || newMark) out.push("\\ No newline at end of file");
  });
  return out.join("\n");
}
