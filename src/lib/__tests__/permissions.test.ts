import { describe, it, expect, beforeEach } from "vitest";
import {
  WritePermissionDeniedError,
  ensureWriteAccess,
  isPermissionError,
} from "../permissions";
import { __resetFileStoreForTests, storeDirectory, storeFile } from "../fileStore";
import { copyToSide } from "../folderOps";
import { saveTextToFile } from "../api";

function mockHandle(overrides: Record<string, unknown> = {}): FileSystemHandle {
  return { kind: "directory", ...overrides } as unknown as FileSystemHandle;
}

function makeFile(name: string, content: string): File {
  return new File([content], name, { type: "text/plain" });
}

beforeEach(() => {
  __resetFileStoreForTests();
});

describe("isPermissionError", () => {
  it("flags denial errors and platform permission errors", () => {
    expect(isPermissionError(new WritePermissionDeniedError("x"))).toBe(true);
    expect(isPermissionError({ name: "NotAllowedError" })).toBe(true);
    expect(isPermissionError({ name: "SecurityError" })).toBe(true);
  });

  it("ignores ordinary failures", () => {
    expect(isPermissionError(new Error("boom"))).toBe(false);
    expect(isPermissionError(null)).toBe(false);
    expect(isPermissionError(undefined)).toBe(false);
  });
});

describe("ensureWriteAccess", () => {
  it("no-ops for handles without permission methods (mocks, old browsers)", async () => {
    await expect(ensureWriteAccess(mockHandle(), "x")).resolves.toBeUndefined();
  });

  it("no-ops when queryPermission throws", async () => {
    const h = mockHandle({
      queryPermission: async () => {
        throw new Error("unsupported");
      },
      requestPermission: async () => "denied",
    });
    await expect(ensureWriteAccess(h, "x")).resolves.toBeUndefined();
  });

  it("resolves without prompting when already granted", async () => {
    let requested = false;
    const h = mockHandle({
      queryPermission: async () => "granted",
      requestPermission: async () => {
        requested = true;
        return "granted";
      },
    });
    await expect(ensureWriteAccess(h, "x")).resolves.toBeUndefined();
    expect(requested).toBe(false);
  });

  it("requests once when permission is still prompt", async () => {
    let requested = false;
    const h = mockHandle({
      queryPermission: async () => "prompt",
      requestPermission: async () => {
        requested = true;
        return "granted";
      },
    });
    await expect(ensureWriteAccess(h, "x")).resolves.toBeUndefined();
    expect(requested).toBe(true);
  });

  it("throws WritePermissionDeniedError when the user denies", async () => {
    const h = mockHandle({
      queryPermission: async () => "prompt",
      requestPermission: async () => "denied",
    });
    await expect(ensureWriteAccess(h, "docs")).rejects.toBeInstanceOf(
      WritePermissionDeniedError
    );
    await expect(ensureWriteAccess(h, "docs")).rejects.toThrow(/docs/);
  });

  it("throws WritePermissionDeniedError when requesting itself fails", async () => {
    const denied = new DOMException("rejected", "NotAllowedError");
    const h = mockHandle({
      queryPermission: async () => "prompt",
      requestPermission: async () => {
        throw denied;
      },
    });
    await expect(ensureWriteAccess(h, "x")).rejects.toBeInstanceOf(
      WritePermissionDeniedError
    );
  });
});

describe("write wiring", () => {
  it("copyToSide surfaces denial instead of a raw platform error", async () => {
    const denying = mockHandle({
      queryPermission: async () => "prompt",
      requestPermission: async () => "denied",
    }) as unknown as FileSystemDirectoryHandle;
    const left = storeDirectory("L", new Map([["a.txt", makeFile("a.txt", "A")]]));
    const right = storeDirectory("R", new Map(), denying);
    await expect(copyToSide("left-to-right", left, right, "a.txt")).rejects.toBeInstanceOf(
      WritePermissionDeniedError
    );
  });

  it("saveTextToFile surfaces denial instead of silently downloading", async () => {
    const denyingFileHandle = {
      kind: "file",
      queryPermission: async () => "prompt",
      requestPermission: async () => "denied",
      createWritable: async () => {
        throw new Error("must not be reached");
      },
    } as unknown as FileSystemFileHandle;
    const key = storeFile(makeFile("note.txt", "old"), denyingFileHandle);
    await expect(saveTextToFile(key, "note.txt", "new")).rejects.toBeInstanceOf(
      WritePermissionDeniedError
    );
  });

  it("saveTextToFile still writes through a granted handle", async () => {
    let written = "";
    const grantedHandle = {
      kind: "file",
      queryPermission: async () => "granted",
      requestPermission: async () => "granted",
      createWritable: async () => ({
        write: async (c: string) => {
          written = c;
        },
        close: async () => {},
      }),
    } as unknown as FileSystemFileHandle;
    const key = storeFile(makeFile("note.txt", "old"), grantedHandle);
    const res = await saveTextToFile(key, "note.txt", "new content");
    expect(res.mode).toBe("handle");
    expect(written).toBe("new content");
  });
});
