/**
 * .gitignore matching for Folder Compare, following the rules in
 * `git help gitignore`:
 *
 * - blank lines and `#` comments are skipped; `\#` / `\!` escape them
 * - `!pattern` re-includes a previously ignored path (last match wins)
 * - a trailing `/` matches directories only
 * - a pattern with a `/` at the start or middle is anchored to the
 *   directory containing the .gitignore; otherwise it matches a name at
 *   any depth
 * - `*` and `?` never cross `/`; leading `**` + `/`, `/**` + `/` and a
 *   trailing `/**` span any number of directories
 * - everything inside an ignored directory is ignored, and cannot be
 *   re-included by a negation (git doesn't descend into it)
 *
 * Matching is case-insensitive to line up with Folder Compare's default.
 */

interface GitPattern {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

export interface GitIgnoreMatcher {
  /** Directory containing the .gitignore, "" for the compared root. */
  baseDir: string;
  patterns: GitPattern[];
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atStart = i === 0 || glob[i - 1] === "/";
        const atEnd = i + 2 === glob.length;
        if (atStart && glob[i + 2] === "/") {
          re += "(?:.*/)?"; // "**/" — zero or more leading directories
          i += 3;
          continue;
        }
        if (atStart && atEnd) {
          re += ".*"; // trailing "/**" — everything inside
          i += 2;
          continue;
        }
        re += "[^/]*"; // "**" elsewhere behaves like "*"
        i += 2;
        continue;
      }
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close === -1) {
        re += "\\[";
      } else {
        let body = glob.slice(i + 1, close).replace(/\\/g, "\\\\");
        if (body.startsWith("!")) body = "^" + body.slice(1);
        re += `[${body}]`;
        i = close;
      }
    } else if (c === "\\" && i + 1 < glob.length) {
      re += glob[i + 1].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      i++;
    } else {
      re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
    }
    i++;
  }
  return new RegExp(`^${re}$`, "i");
}

export function parseGitIgnore(content: string, baseDir: string): GitIgnoreMatcher {
  const patterns: GitPattern[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    // Trailing spaces are insignificant unless escaped.
    let line = rawLine.replace(/(?<!\\)\s+$/, "");
    if (line === "" || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\#") || line.startsWith("\\!")) {
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (line === "") continue;
    try {
      patterns.push({ negated, dirOnly, anchored, regex: globToRegExp(line) });
    } catch {
      // A malformed pattern (e.g. a bad character class) is skipped, as git does.
    }
  }
  return { baseDir, patterns };
}

/** Last-match-wins verdict for one path, ignoring its ancestors. */
function matchSelf(relPath: string, isDirectory: boolean, matchers: GitIgnoreMatcher[]): boolean {
  let ignored = false;
  for (const { baseDir, patterns } of matchers) {
    let subPath: string;
    if (baseDir === "") subPath = relPath;
    else if (relPath.startsWith(baseDir + "/")) subPath = relPath.slice(baseDir.length + 1);
    else continue;
    const name = subPath.slice(subPath.lastIndexOf("/") + 1);
    for (const p of patterns) {
      if (p.dirOnly && !isDirectory) continue;
      if (p.regex.test(p.anchored ? subPath : name)) ignored = !p.negated;
    }
  }
  return ignored;
}

/**
 * True when `relPath` is ignored by the given matchers (ordered root-first,
 * as returned by `buildMatchers`).
 */
export function isIgnored(
  relPath: string,
  isDirectory: boolean,
  matchers: GitIgnoreMatcher[]
): boolean {
  if (matchers.length === 0) return false;
  const segments = relPath.split("/");
  for (let i = 1; i < segments.length; i++) {
    if (matchSelf(segments.slice(0, i).join("/"), true, matchers)) return true;
  }
  return matchSelf(relPath, isDirectory, matchers);
}

/** Read and parse every .gitignore in a picked folder, ancestors before descendants. */
export async function buildMatchers(files: Map<string, File>): Promise<GitIgnoreMatcher[]> {
  const entries: Array<{ relPath: string; file: File }> = [];
  for (const [relPath, file] of files) {
    if (relPath === ".gitignore" || relPath.endsWith("/.gitignore")) {
      entries.push({ relPath, file });
    }
  }
  entries.sort((a, b) => a.relPath.split("/").length - b.relPath.split("/").length);
  const out: GitIgnoreMatcher[] = [];
  for (const { relPath, file } of entries) {
    try {
      const text = await file.text();
      const baseDir = relPath === ".gitignore" ? "" : relPath.slice(0, -"/.gitignore".length);
      const m = parseGitIgnore(text, baseDir);
      if (m.patterns.length > 0) out.push(m);
    } catch {
      // An unreadable .gitignore just contributes no patterns.
    }
  }
  return out;
}
