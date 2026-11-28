import { describe, expect, it } from "vitest";
import { getParentFolderPair } from "../navigation";

describe("getParentFolderPair (Compare Parent Folders)", () => {
  it("returns the folders that contain two items opened from folder compares", () => {
    expect(getParentFolderPair("browser://r1/left/src/app.ts", "browser://r2/right/src/app.ts")).toEqual({
      left: "browser://r1/left/src",
      right: "browser://r2/right/src",
    });
  });

  it("gives the root itself for an item directly inside the root", () => {
    expect(getParentFolderPair("browser://r1/left/app.ts", "browser://r2/right/app.ts")).toEqual({
      left: "browser://r1/left",
      right: "browser://r2/right",
    });
  });

  it("is null when either side is already at its root (nothing authorized above it)", () => {
    expect(getParentFolderPair("browser://r1/left", "browser://r2/right/src")).toBeNull();
    expect(getParentFolderPair("browser://r1/left/src", "browser://r2/right")).toBeNull();
  });

  it("is null when a side is missing or not a provider path", () => {
    expect(getParentFolderPair(undefined, "browser://r2/right/src")).toBeNull();
    expect(getParentFolderPair("browser://r1/left/src", "")).toBeNull();
    expect(getParentFolderPair("C:\\a\\b", "C:\\a\\c")).toBeNull();
  });
});
