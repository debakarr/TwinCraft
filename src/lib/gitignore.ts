/* Minimal .gitignore matcher for folder compare.
   Supports common patterns: *, ?, **, trailing slash for dirs, ! negation.
   Not a full git implementation, but handles node_modules/, dist/, *.log, etc.
*/

function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function gitGlobToRegExp(pattern: string): RegExp {
  // pattern has already had leading/trailing slash & neg/dir flags stripped
  // Convert gitignore globs to regex anchored to whole string.
  // Use same replacement as folderOps glob but with ** -> .*
  let escaped = escapeRe(pattern);
  // Use placeholder for **
  escaped = escaped.replace(/\*\*/g, "\u0001");
  escaped = escaped.replace(/\*/g, "[^/]*");
  escaped = escaped.replace(/\u0001/g, ".*");
  escaped = escaped.replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i");
}

interface GitPattern {
  negated: boolean;
  dirOnly: boolean;
  hasSlash: boolean;
  regex: RegExp;
  raw: string;
}

export interface GitIgnoreMatcher {
  /** baseDir is dir containing the .gitignore, "" for repo root */
  baseDir: string;
  patterns: GitPattern[];
}

export function parseGitIgnore(content: string, baseDir: string): GitIgnoreMatcher {
  const patterns: GitPattern[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    // handle escaped # / !  (git allows \# and \! at start)
    if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1).trim();
      if (line === "") continue;
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    // leading slash anchors to baseDir, but we treat same as hasSlash;
    // keep for hasSlash detection before stripping.
    const hasSlash = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (line === "") continue;
    patterns.push({
      negated,
      dirOnly,
      hasSlash,
      regex: gitGlobToRegExp(line),
      raw: rawLine,
    });
  }
  return { baseDir, patterns };
}

function matchPattern(
  pattern: GitPattern,
  relPath: string,
  isDirectory: boolean,
  baseDir: string
): boolean {
  // Compute subPath relative to this .gitignore location
  let subPath: string;
  if (baseDir === "") {
    subPath = relPath;
  } else if (relPath === baseDir) {
    subPath = "";
  } else if (relPath.startsWith(baseDir + "/")) {
    subPath = relPath.slice(baseDir.length + 1);
  } else {
    return false;
  }

  if (subPath === "") return false;

  if (pattern.dirOnly && !isDirectory) {
    // For a file inside an ignored directory, e.g., node_modules/foo.js
    // the directory pattern node_modules/ should also ignore its contents.
    // We handle "contents" by checking ancestor segments below.
  }

  const segments = subPath.split("/");

  if (!pattern.hasSlash) {
    // pattern without slash matches at any depth against any segment (or basename)
    // git docs: "pattern without slash matches at any level"
    for (const seg of segments) {
      if (pattern.regex.test(seg)) {
        if (pattern.dirOnly) {
          // directory pattern without slash matches if seg itself is directory-like
          // For files, need to check if any ancestor dir segment matches
          // Here we match if any segment matches, regardless of file/dir,
          // because we treat contained files as ignored if their ancestor dir matches.
          // The isDirectory flag of the entry isn't enough for descendant files,
          // so we allow matching any segment.
          return true;
        }
        return true;
      }
    }
    return false;
  }

  // hasSlash: anchored to baseDir, test full subPath
  if (pattern.regex.test(subPath)) {
    if (pattern.dirOnly && !isDirectory) {
      // e.g., pattern dist with dirOnly should match dist/file as well via prefix check
      // Already tested exact, but need prefix match for contents
      return false;
    }
    return true;
  }
  // Also, for dirOnly with slash, the contents under that dir should be ignored.
  // e.g., pattern "build/output/" matches "build/output/file.txt"
  // We check if subPath starts with pattern prefix + "/"
  if (pattern.dirOnly) {
    // reconstruct original pattern without regex to get literal prefix for dir contents
    // Use regex source is escaped, but we can check via segment prefix:
    // If file path starts with pattern's literal segments prefix, we consider ignored.
    // Simplistic: check if subPath starts with patternRawWithoutWildcards prefix
    // Instead, we test if subPath === patternStr or subPath starts with patternStr + "/"
    // To avoid complex, we derive patternStr from raw (without trailing slash/leading slash/negation)
    let literal = pattern.raw.trim();
    if (literal.startsWith("!")) literal = literal.slice(1).trim();
    if (literal.startsWith("/")) literal = literal.slice(1);
    if (literal.endsWith("/")) literal = literal.slice(0, -1);
    // literal may still contain globs; if it contains * ? [ then prefix matching is ambiguous
    // For common dir patterns like "node_modules" or "dist", it's literal.
    if (!/[*?[\]]/.test(literal)) {
      if (subPath === literal || subPath.startsWith(literal + "/")) return true;
    } else {
      // For globbed dir pattern like "temp-*/", test ancestor dirs via regex segments?
      // Try matching any parent dir path
      const parentDirs: string[] = [];
      let acc = "";
      for (let i = 0; i < segments.length - (isDirectory ? 0 : 1); i++) {
        acc = acc ? `${acc}/${segments[i]}` : segments[i];
        parentDirs.push(acc);
      }
      for (const dir of parentDirs) {
        if (pattern.regex.test(dir)) return true;
      }
    }
  } else {
    // For non-dirOnly with slash but file inside ignored dir?
    // Not needed
  }
  // Also need to handle case where file is inside directory matched by slashless dirOnly pattern
  // That case already handled above via !hasSlash branch (any segment match)
  // For hasSlash dirOnly like "a/b/" that contains file "a/b/c/d.txt", our earlier regex test for subPath "a/b/c/d.txt"
  // fails, but we should consider ancestor dir "a/b" matches.
  // Try ancestor dirs matching
  if (pattern.dirOnly) {
    // check parent dirs of subPath
    let acc = "";
    for (let i = 0; i < segments.length - (isDirectory ? 0 : 1); i++) {
      acc = acc ? `${acc}/${segments[i]}` : segments[i];
      if (pattern.regex.test(acc)) return true;
    }
  }

  return false;
}

export function isIgnored(
  relPath: string,
  isDirectory: boolean,
  matchers: GitIgnoreMatcher[]
): boolean {
  let ignored = false;
  // Git applies patterns in order, later overrides earlier, and deeper .gitignore overrides? Our flattened order is
  // matchers discovered closer to root first then nested; we iterate matchers in order they were collected
  for (const matcher of matchers) {
    for (const pat of matcher.patterns) {
      if (matchPattern(pat, relPath, isDirectory, matcher.baseDir)) {
        ignored = !pat.negated;
      }
    }
  }
  return ignored;
}

export function collectGitIgnoreMatchers(files: Map<string, File>): GitIgnoreMatcher[] {
  const matchers: GitIgnoreMatcher[] = [];
  for (const [relPath, file] of files) {
    const base = relPath.split("/").pop() ?? "";
    if (base !== ".gitignore") continue;
    // We need the file content synchronously, but File is async via text()
    // This collector will be async in folderOps, so we handle separately.
    // This function is placeholder for sync version where content already read.
    void file;
  }
  void isIgnored;
  return matchers;
}

// Async helper used by folderOps: reads all .gitignore files from the stored Map
export async function buildMatchers(files: Map<string, File>): Promise<GitIgnoreMatcher[]> {
  const out: GitIgnoreMatcher[] = [];
  // Collect all .gitignore file entries first
  const entries: Array<{ relPath: string; file: File }> = [];
  for (const [relPath, file] of files) {
    if (relPath === ".gitignore" || relPath.endsWith("/.gitignore")) {
      entries.push({ relPath, file });
    }
  }
  // Sort so root .gitignore comes first, then deeper
  entries.sort((a, b) => a.relPath.length - b.relPath.length);
  for (const { relPath, file } of entries) {
    try {
      const text = await file.text();
      const baseDir = relPath === ".gitignore" ? "" : relPath.slice(0, -"/.gitignore".length);
      const m = parseGitIgnore(text, baseDir);
      if (m.patterns.length > 0) out.push(m);
    } catch {
      // ignore read errors
    }
  }
  return out;
}
