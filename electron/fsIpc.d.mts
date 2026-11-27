export const MAX_IPC_CHUNK_BYTES: number;

export function createAppUrlMatcher(opts: {
  devServerUrl?: string;
  indexUrl: string;
}): (url: string) => boolean;

export function assertAuthorizedIpcSender(
  event:
    | {
        sender?: { mainFrame?: unknown };
        senderFrame?: { url?: string; parent?: unknown } | null;
      }
    | null
    | undefined,
  isAppUrl: (url: string) => boolean
): void;

export interface DesktopFsHandler {
  registerRoot(
    absPath: string,
    expectedKind?: "file" | "dir",
    opts?: { readOnly?: boolean }
  ): Promise<{ rootId: string; name: string; kind: "file" | "dir" }>;
  registerSaveDirectory(
    absFilePath: string
  ): Promise<{ rootId: string; name: string; kind: "dir"; fileName: string }>;
  resolveExistingFilePath(rootId: string, relPath: string): Promise<string>;
  unregisterRoot(rootId: string): boolean;
  handleRequest(
    req: Record<string, unknown>
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }>;
  dispose(): Promise<void>;
}

export function createDesktopFsHandler(options?: {
  maxChunkBytes?: number;
  trashItem?: (absPath: string) => Promise<void>;
}): DesktopFsHandler;
