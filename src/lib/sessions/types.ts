import type { ComparisonRules } from "@/lib/compare/rules";
import type { NavigationState, SessionDescriptor } from "@/lib/views/types";

export type ThemePreference = "light" | "dark" | "system";

export interface SessionRecord {
  id: string;
  name: string;
  /** Resolved view + inputs + format + rules. */
  descriptor: SessionDescriptor;
  /** Persisted, serializable UI state. Never store File/ArrayBuffer here. */
  viewState: Record<string, unknown>;
  /** Immutable inputs: no writes, no sync, no merge output. */
  locked: boolean;
  tags: string[];
  folderId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Preserve unknown fields across migrations on a best-effort basis. */
  [key: string]: unknown;
}

export interface SessionFolder {
  id: string;
  name: string;
  parentId: string | null;
  order: number;
}

export interface TabState {
  id: string;
  sessionId: string;
  /** Pinned tabs survive "close others" and "close to the right". */
  pinned: boolean;
  /** Derived at runtime; persisted only to warn after a crash. */
  dirty: boolean;
  /** Per-tab Back/Forward navigation stack (active descriptor is stack[index]). */
  navigation?: NavigationState;
  /** Optional cached display title when no saved session record is linked. */
  title?: string;
}

export interface Workspace {
  id: string;
  name: string;
  /** Ordered open tabs. */
  tabs: TabState[];
  activeTabId: string | null;
  /** Optional per-tab scroll/selection snapshot keyed by tabId or sessionId. */
  tabState: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface ClosedTabEntry {
  tab: TabState;
  index: number;
  closedAt: number;
}

export interface PersistedStateV2 {
  version: 2;
  theme: ThemePreference;
  fontSize: number;
  sessions: SessionRecord[];
  folders: SessionFolder[];
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  /** Last opened workspace, restored on boot when autoRestore is true. */
  autoRestore: boolean;
}

export interface PersistedStateV4 {
  version: 4;
  theme: ThemePreference;
  fontSize: number;
  comparisonRules?: ComparisonRules;
  sessions: SessionRecord[];
  folders: SessionFolder[];
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  tabs: TabState[];
  activeTabId: string | null;
  autoRestore: boolean;
  navigation: NavigationState;
  [key: string]: unknown;
}

export interface StorageHealth {
  /** Result of navigator.storage.persist(): true, false, or null if unsupported/pending. */
  persisted: boolean | null;
  /** Visible warning when localStorage write hit quota. */
  quotaError: string | null;
  /** Visible notice when migration failed and a backup was saved, or dirty tabs were recovered. */
  migrationNotice: string | null;
}

export interface ExportedSessionsPayload {
  schema: "twincraft.sessions";
  version: 2;
  exportedAt: number;
  sessions: SessionRecord[];
  folders: SessionFolder[];
}

export interface ImportSessionsResult {
  valid: SessionRecord[];
  folders: SessionFolder[];
  rejected: Array<{ name?: string; reason: string }>;
}

export interface PendingDirtyClose {
  tabIds: string[];
  dirtyTabIds: string[];
  /** Action label shown in modal title, e.g. "Close tab" or "Close other tabs". */
  reason: string;
}
