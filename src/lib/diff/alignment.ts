/**
 * Manual alignment command validation and resolution (`pair`, `isolate`, `unalign`).
 *
 * All ranges are 0-based half-open `[start, end)`.
 * Invalid commands (out-of-bounds, empty/inverted, overlapping, or crossing)
 * throw `InvalidAlignmentError` at the API boundary.
 */
import {
  InvalidAlignmentError,
  type AlignmentCommand,
} from "./strategy";

export type ActiveAlignment =
  | { kind: "pair"; left: [number, number]; right: [number, number] }
  | { kind: "isolate"; left: [number, number]; right: [number, number] };

function isInt(n: number): boolean {
  return typeof n === "number" && Number.isInteger(n);
}

function rangesOverlap(a: [number, number], b: [number, number]): boolean {
  return a[0] < b[1] && b[0] < a[1];
}

/**
 * Validate raw `AlignmentCommand[]` against `(leftLen, rightLen)` and resolve
 * `unalign` removals into a sorted, strictly non-overlapping, monotonic list of
 * active `pair` / `isolate` commands.
 */
export function resolveAlignments(
  commands: readonly AlignmentCommand[],
  leftLen: number,
  rightLen: number
): ActiveAlignment[] {
  if (commands.length === 0) return [];

  const active: Array<{ cmd: ActiveAlignment; index: number }> = [];

  for (let idx = 0; idx < commands.length; idx++) {
    const cmd = commands[idx];
    const [ls, le] = cmd.left;
    const [rs, re] = cmd.right;

    if (!isInt(ls) || !isInt(le) || !isInt(rs) || !isInt(re)) {
      throw new InvalidAlignmentError(
        "invalid-range",
        idx,
        cmd,
        `Alignment #${idx} (${cmd.kind}) must use integer line bounds.`
      );
    }

    if (ls < 0 || le < 0 || ls > leftLen || le > leftLen || rs < 0 || re < 0 || rs > rightLen || re > rightLen) {
      throw new InvalidAlignmentError(
        "out-of-bounds",
        idx,
        cmd,
        `Alignment #${idx} (${cmd.kind}) is out of bounds for lengths (${leftLen}, ${rightLen}).`
      );
    }

    if (ls > le || rs > re) {
      throw new InvalidAlignmentError(
        "invalid-range",
        idx,
        cmd,
        `Alignment #${idx} (${cmd.kind}) has inverted range bounds.`
      );
    }

    if (cmd.kind === "pair" || cmd.kind === "isolate") {
      if (ls === le || rs === re) {
        throw new InvalidAlignmentError(
          "invalid-range",
          idx,
          cmd,
          `Alignment #${idx} (${cmd.kind}) requires non-empty ranges on both sides.`
        );
      }
      active.push({
        cmd: {
          kind: cmd.kind,
          left: [ls, le],
          right: [rs, re],
        },
        index: idx,
      });
    } else if (cmd.kind === "unalign") {
      if (ls === le && rs === re) {
        throw new InvalidAlignmentError(
          "invalid-range",
          idx,
          cmd,
          `Alignment #${idx} (unalign) requires at least one non-empty range.`
        );
      }
      // Remove any previously forced pair/isolate overlapping the unalign target.
      for (let k = active.length - 1; k >= 0; k--) {
        const entry = active[k].cmd;
        const leftHit = ls < le && rangesOverlap(entry.left, [ls, le]);
        const rightHit = rs < re && rangesOverlap(entry.right, [rs, re]);
        if ((ls < le && rs < re && leftHit && rightHit) || (ls === le && rightHit) || (rs === re && leftHit)) {
          active.splice(k, 1);
        }
      }
    }
  }

  // Sort active commands by leftStart ascending and reject any overlap or crossing.
  active.sort((a, b) => a.cmd.left[0] - b.cmd.left[0] || a.cmd.right[0] - b.cmd.right[0]);

  for (let i = 1; i < active.length; i++) {
    const prev = active[i - 1];
    const curr = active[i];
    if (curr.cmd.left[0] < prev.cmd.left[1]) {
      throw new InvalidAlignmentError(
        "overlapping",
        curr.index,
        curr.cmd,
        `Alignment #${curr.index} left range [${curr.cmd.left[0]}, ${curr.cmd.left[1]}) overlaps previous alignment.`
      );
    }
    if (curr.cmd.right[0] < prev.cmd.right[1]) {
      throw new InvalidAlignmentError(
        "overlapping",
        curr.index,
        curr.cmd,
        `Alignment #${curr.index} right range [${curr.cmd.right[0]}, ${curr.cmd.right[1]}) overlaps or crosses previous alignment.`
      );
    }
  }

  return active.map((entry) => entry.cmd);
}
