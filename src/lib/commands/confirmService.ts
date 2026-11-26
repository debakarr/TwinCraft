/**
 * Framework-agnostic confirmation dialog service for destructive commands (#31).
 *
 * Commands never call native browser confirm dialogs directly. The UI registers
 * a themed, keyboard-accessible modal handler via `setConfirmHandler`, while
 * headless tests/CLI can plug in a deterministic handler.
 */
export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

export type ConfirmHandler = (req: ConfirmRequest) => Promise<boolean> | boolean;

let activeConfirmHandler: ConfirmHandler | null = null;

export function setConfirmHandler(handler: ConfirmHandler | null): void {
  activeConfirmHandler = handler;
}

export function getConfirmHandler(): ConfirmHandler | null {
  return activeConfirmHandler;
}

/**
 * Ask the active confirmation service for user approval.
 * Defaults to `false` (safe cancel) if no confirmation handler is registered.
 */
export async function requestConfirmation(req: ConfirmRequest): Promise<boolean> {
  if (!activeConfirmHandler) return false;
  return Boolean(await activeConfirmHandler(req));
}
