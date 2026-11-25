import type { CompareStats, DiffLine } from "@/types";

export type CopyDirection = "left-to-right" | "right-to-left";

export interface CopyResult {
  lines: DiffLine[];
  stats: CompareStats;
}

function equalized(line: DiffLine, dir: CopyDirection): DiffLine {
  const src = dir === "left-to-right" ? line.left_content : line.right_content;
  const srcTokens = dir === "left-to-right" ? line.left_tokens : line.right_tokens;
  const next: DiffLine = {
    ...line,
    left_content: dir === "right-to-left" ? src : line.left_content,
    right_content: dir === "left-to-right" ? src : line.right_content,
    line_number_left: dir === "right-to-left" ? line.line_number_right ?? line.line_number_left : line.line_number_left,
    line_number_right: dir === "left-to-right" ? line.line_number_right ?? line.line_number_left : line.line_number_right,
    change_type: "equal",
    inline_diffs: [],
  };
  if (dir === "left-to-right") {
    if (srcTokens) next.right_tokens = srcTokens;
    else delete next.right_tokens;
  } else {
    if (srcTokens) next.left_tokens = srcTokens;
    else delete next.left_tokens;
  }
  delete next.unimportant;
  delete next.left_unimportant;
  delete next.right_unimportant;
  return next;
}

const STAT_KEY: Record<Exclude<DiffLine["change_type"], "equal">, keyof CompareStats> = {
  inserted: "inserted_lines",
  deleted: "deleted_lines",
  modified: "modified_lines",
};

export function copyBlock(
  lines: DiffLine[],
  rowIndexes: number[],
  stats: CompareStats,
  dir: CopyDirection
): CopyResult {
  const out = [...lines];
  const s = { ...stats };
  for (const i of rowIndexes) {
    const line = lines[i];
    if (!line || line.change_type === "equal") continue;
    if (dir === "left-to-right" && line.left_content === null) continue;
    if (dir === "right-to-left" && line.right_content === null) continue;

    s[STAT_KEY[line.change_type]]--;
    if (line.unimportant && s.unimportant_lines && s.unimportant_lines > 0) {
      s.unimportant_lines--;
    }
    s.equal_lines++;
    out[i] = equalized(line, dir);
  }
  return { lines: out, stats: s };
}

export function copyAll(
  lines: DiffLine[],
  stats: CompareStats,
  dir: CopyDirection
): CopyResult {
  const out: DiffLine[] = [];
  for (const line of lines) {
    if (dir === "left-to-right") {
      if (line.left_content === null) continue;
      out.push(equalized(line, dir));
    } else {
      if (line.right_content === null) continue;
      out.push(equalized(line, dir));
    }
  }
  const s: CompareStats = {
    ...stats,
    equal_lines: out.length,
    inserted_lines: 0,
    deleted_lines: 0,
    modified_lines: 0,
    ...(stats.unimportant_lines !== undefined ? { unimportant_lines: 0 } : undefined),
  };
  return { lines: out, stats: s };
}
