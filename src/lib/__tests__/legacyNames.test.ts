import { describe, expect, it } from "vitest";
import {
  LEGACY_FORMAT_PACK_SCHEMA,
  LEGACY_SETTINGS_PACKAGE_FORMAT,
  LEGACY_SNAPSHOT_FORMAT_ID,
} from "@/lib/legacyNames";
import { parseSnapshotHeaderLine } from "@/lib/snapshot/format";
import { previewSettingsImport } from "@/lib/settings/package";
import { previewFormatPackImport } from "@/lib/formats/pack";

describe("files written under the previous product name are still read", () => {
  it("settings package", () => {
    const r = previewSettingsImport(
      JSON.stringify({ format: LEGACY_SETTINGS_PACKAGE_FORMAT, version: 1, createdAt: "x", groups: {} }),
      { global: {}, byView: {} },
      "merge"
    );
    expect(JSON.stringify(r)).not.toContain("invalidFormat");
  });

  it("format pack", () => {
    const r = previewFormatPackImport(
      JSON.stringify({ format: LEGACY_FORMAT_PACK_SCHEMA, version: 1, createdAt: "x", formats: [] }),
      []
    );
    expect(r.errors.join(" ")).not.toContain("Expected format");
  });

  it("snapshot header", () => {
    const header = {
      format: LEGACY_SNAPSHOT_FORMAT_ID,
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      root: "/r",
      options: {},
    };
    let message = "";
    try {
      parseSnapshotHeaderLine(JSON.stringify(header));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain("Unrecognized snapshot format");
  });
});
