/**
 * File System Access API write-permission helpers.
 *
 * Picking a folder/file only guarantees *read* access. Any write
 * (`getFileHandle(create)`, `getDirectoryHandle(create)`, `removeEntry`,
 * `createWritable`) needs `readwrite` permission, which the browser grants
 * only via `requestPermission()` — and only during a user gesture (a copy /
 * save / delete click qualifies). Handles restored from IndexedDB after a
 * reload also lose their grant, so permission must be (re-)ensured at every
 * write, not just at pick time.
 *
 * Everything here degrades gracefully: handles without
 * query/requestPermission (mocked handles in tests, older browsers) are
 * left alone and the write attempt itself decides.
 */

export class WritePermissionDeniedError extends Error {
  readonly code = "EACCES" as const;
  readonly target: string;

  constructor(target: string) {
    super(
      `Write access to "${target}" was not granted. ` +
        `Pick it again via Browse and choose "Save"/"Allow" when the browser asks for write permission.`
    );
    this.name = "WritePermissionDeniedError";
    this.target = target;
  }
}

interface PermissionCapableHandle {
  queryPermission?: (desc: { mode: "readwrite" }) => Promise<string>;
  requestPermission?: (desc: { mode: "readwrite" }) => Promise<string>;
}

/** True for our denial error and for the platform's permission errors. */
export function isPermissionError(e: unknown): boolean {
  if (e instanceof WritePermissionDeniedError) return true;
  const name = (e as { name?: unknown } | null | undefined)?.name;
  return name === "NotAllowedError" || name === "SecurityError";
}

/**
 * Ensure `readwrite` permission on a file or directory handle.
 * Resolves when writing may proceed; throws WritePermissionDeniedError
 * when the browser/user refuses (callers must surface this, not silently
 * fall back to a download — that hides the real problem).
 */
export async function ensureWriteAccess(
  handle: FileSystemHandle,
  targetName: string
): Promise<void> {
  const h = handle as unknown as PermissionCapableHandle;
  if (typeof h.queryPermission !== "function" || typeof h.requestPermission !== "function") {
    return;
  }
  let state: string;
  try {
    state = await h.queryPermission({ mode: "readwrite" });
  } catch {
    return;
  }
  if (state === "granted") return;
  let next: string;
  try {
    next = await h.requestPermission({ mode: "readwrite" });
  } catch {
    throw new WritePermissionDeniedError(targetName);
  }
  if (next !== "granted") throw new WritePermissionDeniedError(targetName);
}
