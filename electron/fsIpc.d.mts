export const MAX_IPC_CHUNK_BYTES: number;

export interface DesktopFsHandler {
  registerRoot(
    absPath: string,
    expectedKind?: "file" | "dir"
  ): Promise<{ rootId: string; name: string; kind: "file" | "dir" }>;
  unregisterRoot(rootId: string): boolean;
  handleRequest(
    req: Record<string, unknown>
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }>;
  dispose(): Promise<void>;
}

export function createDesktopFsHandler(options?: { maxChunkBytes?: number }): DesktopFsHandler;
