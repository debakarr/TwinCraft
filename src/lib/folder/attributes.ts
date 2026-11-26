/**
 * Windows file attributes and Unix mode / uid / gid metadata comparison.
 * Pure, worker-safe. Missing provider fields are marked `unsupported`, never failed.
 */
import { DEFAULT_WINDOWS_ATTR_MASK, type AttributeTest, type ComparisonDetail, type EntrySideInfo } from "./criteria";

export interface AttributeCompareOutcome {
  metadata: NonNullable<ComparisonDetail["metadata"]>;
  /** Requested fields that the provider did not supply on one or both sides. */
  unsupportedFields: string[];
  /** Human-readable reasons for any detected differences. */
  reasons: string[];
}

export function formatUnixMode(mode: number | undefined): string {
  if (mode === undefined) return "—";
  return `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
}

/**
 * Compare attributes and Unix metadata between two entry sides.
 * Returns `undefined` when attribute comparison is disabled.
 */
export function compareAttributes(
  left: Pick<EntrySideInfo, "mode" | "uid" | "gid" | "attrs">,
  right: Pick<EntrySideInfo, "mode" | "uid" | "gid" | "attrs">,
  test: AttributeTest
): AttributeCompareOutcome | undefined {
  if (!test.enabled) return undefined;

  const diffFields: string[] = [];
  const unsupportedFields: string[] = [];
  const reasons: string[] = [];

  // Compare Windows attributes when windowsMask is explicitly non-zero, or when no Unix fields are selected.
  const checkWindows =
    (test.windowsMask !== undefined && test.windowsMask !== 0) ||
    (!test.unixMode && !test.uid && !test.gid && test.windowsMask !== 0);
  if (checkWindows) {
    const mask = (test.windowsMask ?? DEFAULT_WINDOWS_ATTR_MASK) >>> 0;
    if (mask !== 0) {
      if (left.attrs === undefined || right.attrs === undefined) {
        unsupportedFields.push("attrs");
      } else if (((left.attrs & mask) >>> 0) !== ((right.attrs & mask) >>> 0)) {
        diffFields.push("attrs");
        reasons.push(
          `Windows attributes differ (0x${(left.attrs & mask).toString(16)} vs 0x${(right.attrs & mask).toString(16)})`
        );
      }
    }
  }

  if (test.unixMode) {
    if (left.mode === undefined || right.mode === undefined) {
      unsupportedFields.push("mode");
    } else if ((left.mode & 0o7777) !== (right.mode & 0o7777)) {
      diffFields.push("mode");
      reasons.push(`permissions differ (${formatUnixMode(left.mode)} vs ${formatUnixMode(right.mode)})`);
    }
  }

  if (test.uid) {
    if (left.uid === undefined || right.uid === undefined) {
      unsupportedFields.push("uid");
    } else if (left.uid !== right.uid) {
      diffFields.push("uid");
      reasons.push(`owner uid differs (${left.uid} vs ${right.uid})`);
    }
  }

  if (test.gid) {
    if (left.gid === undefined || right.gid === undefined) {
      unsupportedFields.push("gid");
    } else if (left.gid !== right.gid) {
      diffFields.push("gid");
      reasons.push(`group gid differs (${left.gid} vs ${right.gid})`);
    }
  }

  if (diffFields.length > 0) {
    return {
      metadata: { result: "different", fields: diffFields },
      unsupportedFields,
      reasons,
    };
  }

  if (unsupportedFields.length > 0) {
    return {
      metadata: { result: "unsupported", fields: unsupportedFields },
      unsupportedFields,
      reasons: [],
    };
  }

  return {
    metadata: { result: "equal", fields: [] },
    unsupportedFields: [],
    reasons: [],
  };
}
