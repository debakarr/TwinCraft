/**
 * Error thrown by write-layer operations (`copyToSide`, `deleteEntry`,
 * `syncFolders`, `saveTextToFile`) when invoked on a locked session.
 */
export class SessionLockedError extends Error {
  readonly code = "SESSION_LOCKED" as const;

  constructor(
    message = "Read-only session is locked. Unlock it in Session settings to make changes."
  ) {
    super(message);
    this.name = "SessionLockedError";
  }
}

export const LOCKED_TOOLTIP = "Read-only session. Unlock in Session settings.";

/**
 * Enforce session lock in the write layer. Must be called before performing
 * any mutation (copy, delete, sync, save) so locking is never UI-only.
 */
export function assertSessionUnlocked(locked?: boolean): void {
  if (locked) {
    throw new SessionLockedError();
  }
}
