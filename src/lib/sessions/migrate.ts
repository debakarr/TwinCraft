import { DEFAULT_RULES, fromTextOptions, mergeRules, type ComparisonRules } from "@/lib/compare";
import { resolveFormat } from "@/lib/formats/registry";
import { INPUT_SLOTS, makeSessionInput } from "@/lib/views";
import type {
  InputSlot,
  NavigationState,
  SessionDescriptor,
  SessionInput,
  ViewKind,
} from "@/lib/views/types";
import type { TextCompareOptions } from "@/types";
import { deriveSessionName, sanitizeViewState } from "./sanitize";
import type {
  PersistedStateV2,
  PersistedStateV4,
  SessionFolder,
  SessionRecord,
  TabState,
  ThemePreference,
  Workspace,
} from "./types";

export const STORAGE_KEY = "beyond-compare-store";
export const BACKUP_KEY = "beyond-compare-store-backup";
export const APP_STORE_VERSION = 4;

export const EMPTY_NAVIGATION: NavigationState = { stack: [], index: -1 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDescriptorLike(value: unknown): value is SessionDescriptor {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.view === "string" &&
    isRecord(value.inputs)
  );
}

function isFolderView(view: string): boolean {
  return view === "folder" || view === "folder-merge" || view === "sync";
}

export function hydrateDescriptorFormat(desc: SessionDescriptor): SessionDescriptor {
  if (isFolderView(desc.view) || desc.formatId) return desc;
  const primary = desc.inputs.left ?? desc.inputs.right ?? desc.inputs.base;
  if (!primary?.path) return desc;
  const fmt = resolveFormat({ path: primary.displayName || primary.path });
  return { ...desc, formatId: fmt.id };
}

export function legacyFrameToDescriptor(
  type: ViewKind,
  params: { left?: string; right?: string; base?: string },
  idHint?: string,
  createdAt?: number
): SessionDescriptor {
  const folder = isFolderView(type);
  const kind = folder ? "folder" : "file";
  const inputs: Partial<Record<InputSlot, SessionInput>> = {};
  if (params.left) inputs.left = makeSessionInput("left", params.left, undefined, kind);
  if (params.right) inputs.right = makeSessionInput("right", params.right, undefined, kind);
  if (params.base) inputs.base = makeSessionInput("base", params.base, undefined, kind);

  const primaryPath = params.left || params.right || params.base || "";
  const formatId =
    !folder && primaryPath
      ? resolveFormat({ path: makeSessionInput("left", primaryPath).displayName }).id
      : undefined;

  return {
    id: idHint ?? `migrated_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    view: type,
    inputs,
    ...(formatId ? { formatId } : {}),
    createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : Date.now(),
  };
}

function normalizeDescriptor(raw: unknown): SessionDescriptor | null {
  if (!isDescriptorLike(raw)) return null;
  const inputs: Partial<Record<InputSlot, SessionInput>> = {};
  const folder = isFolderView(raw.view);
  for (const slot of INPUT_SLOTS) {
    const inp = (raw.inputs as Record<string, unknown>)[slot];
    if (isRecord(inp) && typeof inp.path === "string" && inp.path.length > 0) {
      inputs[slot] = {
        slot,
        path: inp.path,
        displayName:
          typeof inp.displayName === "string" && inp.displayName.length > 0
            ? inp.displayName
            : makeSessionInput(slot, inp.path, undefined, folder ? "folder" : "file").displayName,
        ...(inp.kind === "file" || inp.kind === "folder" ? { kind: inp.kind } : {}),
      };
    }
  }
  const base: SessionDescriptor = {
    ...raw,
    id: raw.id,
    view: raw.view as ViewKind,
    inputs,
    ...(raw.options !== undefined ? { options: sanitizeViewState(raw.options) } : {}),
    createdAt: typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  };
  return hydrateDescriptorFormat(base);
}

/**
 * Convert either a legacy v1 `Session` or an existing `SessionRecord` into a
 * normalized `SessionRecord`. Returns null for corrupt records so callers drop
 * only the bad record and keep the rest.
 */
function migrateSessionItem(raw: unknown): SessionRecord | null {
  if (!isRecord(raw)) return null;

  // Already v2/v4 SessionRecord shape
  if (isDescriptorLike(raw.descriptor)) {
    const desc = normalizeDescriptor(raw.descriptor);
    if (!desc) return null;
    const now = Date.now();
    const locked = Boolean(raw.locked);
    const descriptor: SessionDescriptor = locked ? { ...desc, readOnly: true } : desc;
    const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : descriptor.id;
    const name =
      typeof raw.name === "string" && raw.name.trim().length > 0
        ? raw.name.trim()
        : deriveSessionName(descriptor);
    return {
      ...raw,
      id,
      name,
      descriptor,
      viewState: sanitizeViewState(raw.viewState),
      locked,
      tags: Array.isArray(raw.tags)
        ? raw.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [],
      folderId: typeof raw.folderId === "string" ? raw.folderId : null,
      createdAt: typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
    };
  }

  // Legacy v0/v1/v2/v3 flat Session shape
  if (typeof raw.type !== "string" || typeof raw.id !== "string" || !raw.id) {
    return null;
  }

  const now = Date.now();
  const createdAt =
    typeof raw.created === "number" && Number.isFinite(raw.created) ? raw.created : now;
  const updatedAt =
    typeof raw.modified === "number" && Number.isFinite(raw.modified) ? raw.modified : createdAt;

  const descriptor = legacyFrameToDescriptor(
    raw.type as ViewKind,
    {
      left: typeof raw.left_path === "string" ? raw.left_path : undefined,
      right: typeof raw.right_path === "string" ? raw.right_path : undefined,
      base: typeof raw.base_path === "string" ? raw.base_path : undefined,
    },
    `desc_${raw.id}`,
    createdAt
  );

  if (typeof raw.formatId === "string" && raw.formatId) {
    descriptor.formatId = raw.formatId;
  }

  // Preserve unknown fields from the legacy record on a best-effort basis.
  const preserved: Record<string, unknown> = {};
  const knownLegacy = new Set([
    "id",
    "name",
    "type",
    "left_path",
    "right_path",
    "base_path",
    "created",
    "modified",
    "formatId",
  ]);
  for (const [k, v] of Object.entries(raw)) {
    if (!knownLegacy.has(k)) preserved[k] = v;
  }

  const name =
    typeof raw.name === "string" && raw.name.trim().length > 0
      ? raw.name.trim()
      : deriveSessionName(descriptor);

  return {
    ...preserved,
    id: raw.id,
    name,
    descriptor,
    viewState: {},
    locked: Boolean(raw.locked),
    tags: Array.isArray(raw.tags)
      ? raw.tags.filter((t): t is string => typeof t === "string")
      : [],
    folderId: typeof raw.folderId === "string" ? raw.folderId : null,
    createdAt,
    updatedAt,
  };
}

function migrateFolderItem(raw: unknown, fallbackOrder: number): SessionFolder | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || typeof raw.name !== "string") {
    return null;
  }
  return {
    id: raw.id,
    name: raw.name.trim() || "Folder",
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
    order: typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : fallbackOrder,
  };
}

function migrateTabItem(raw: unknown): TabState | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || typeof raw.sessionId !== "string") {
    return null;
  }
  let navigation: NavigationState | undefined;
  if (isRecord(raw.navigation) && Array.isArray(raw.navigation.stack)) {
    const stack = raw.navigation.stack
      .map(normalizeDescriptor)
      .filter((d): d is SessionDescriptor => d !== null);
    const rawIdx = typeof raw.navigation.index === "number" ? raw.navigation.index : stack.length - 1;
    const index = stack.length === 0 ? -1 : Math.max(0, Math.min(stack.length - 1, rawIdx));
    navigation = { stack, index };
  }
  return {
    id: raw.id,
    sessionId: raw.sessionId,
    pinned: Boolean(raw.pinned),
    dirty: Boolean(raw.dirty),
    ...(navigation ? { navigation } : {}),
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
  };
}

function migrateWorkspaceItem(raw: unknown): Workspace | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || typeof raw.name !== "string") {
    return null;
  }
  const tabs = Array.isArray(raw.tabs)
    ? raw.tabs.map(migrateTabItem).filter((t): t is TabState => t !== null)
    : [];
  const activeTabId =
    typeof raw.activeTabId === "string" && tabs.some((t) => t.id === raw.activeTabId)
      ? raw.activeTabId
      : tabs[0]?.id ?? null;
  const now = Date.now();
  return {
    id: raw.id,
    name: raw.name.trim() || "Workspace",
    tabs,
    activeTabId,
    tabState: sanitizeViewState(raw.tabState),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : now,
  };
}

function normalizeTheme(raw: unknown): ThemePreference {
  if (raw === "dark" || raw === "light" || raw === "system") return raw;
  return "light";
}

function normalizeFontSize(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(8, Math.min(32, raw));
  }
  return 14;
}

export function cleanDefaultPersistedState(): PersistedStateV4 {
  return {
    version: 4,
    theme: "light",
    fontSize: 14,
    comparisonRules: mergeRules(DEFAULT_RULES),
    sessions: [],
    folders: [],
    workspaces: [],
    activeWorkspaceId: null,
    tabs: [],
    activeTabId: null,
    autoRestore: true,
    navigation: EMPTY_NAVIGATION,
  };
}

/**
 * Migrate any v0/v1/v2/v3 persisted payload to the v4 store shape (issue #5
 * session/tab/workspace v2 model layered on top of issue #2's v3 navigation).
 * Preserves unknown top-level and per-record fields best-effort.
 */
export function migrateAppState(
  persisted: unknown,
  fromVersion: number
): Record<string, unknown> {
  if (!isRecord(persisted)) return cleanDefaultPersistedState();
  const next: Record<string, unknown> = { ...persisted };

  // Step 1: v0/v1 -> v2 (folderOptions + comparisonRules)
  if (fromVersion < 2) {
    if (isRecord(next.folderOptions)) {
      const fo = { ...next.folderOptions };
      if (fo.content === undefined) {
        fo.content = fo.compare_contents === false ? "none" : "binary";
      }
      next.folderOptions = fo;
    }

    if (isRecord(next.comparisonRules)) {
      next.comparisonRules = mergeRules(
        DEFAULT_RULES,
        next.comparisonRules as Partial<ComparisonRules>
      );
    } else if (isRecord(next.textOptions)) {
      const to = next.textOptions as Partial<TextCompareOptions>;
      next.comparisonRules = fromTextOptions({
        ignore_whitespace: Boolean(to.ignore_whitespace),
        ignore_case: Boolean(to.ignore_case),
        ignore_blank_lines: Boolean(to.ignore_blank_lines),
      });
    } else {
      next.comparisonRules = mergeRules(DEFAULT_RULES);
    }
  }

  // Step 2: v1/v2 -> v3 (navigation stack)
  let nav: NavigationState = EMPTY_NAVIGATION;
  if (isRecord(next.navigation) && Array.isArray(next.navigation.stack)) {
    const stack = next.navigation.stack
      .map(normalizeDescriptor)
      .filter((d): d is SessionDescriptor => d !== null);
    const rawIdx =
      typeof next.navigation.index === "number" ? next.navigation.index : stack.length - 1;
    const index = stack.length === 0 ? -1 : Math.max(0, Math.min(stack.length - 1, rawIdx));
    nav = { stack, index };
  } else {
    const stack: SessionDescriptor[] = [];
    if (Array.isArray(next.comparisonStack)) {
      for (const frame of next.comparisonStack) {
        if (isRecord(frame) && typeof frame.type === "string" && isRecord(frame.params)) {
          stack.push(
            legacyFrameToDescriptor(frame.type as ViewKind, frame.params as {
              left?: string;
              right?: string;
              base?: string;
            })
          );
        }
      }
    }
    if (typeof next.activeComparison === "string" && isRecord(next.activeParams)) {
      stack.push(
        legacyFrameToDescriptor(next.activeComparison as ViewKind, next.activeParams as {
          left?: string;
          right?: string;
          base?: string;
        })
      );
    }
    nav = { stack, index: stack.length > 0 ? stack.length - 1 : -1 };
  }
  next.navigation = nav;

  // Step 3: v3 -> v4 (SessionRecord, SessionFolder, TabState, Workspace)
  const rawSessions = Array.isArray(next.sessions) ? next.sessions : [];
  const sessions: SessionRecord[] = [];
  for (const item of rawSessions) {
    const rec = migrateSessionItem(item);
    if (rec) sessions.push(rec);
  }

  const rawFolders = Array.isArray(next.folders) ? next.folders : [];
  const folders: SessionFolder[] = [];
  rawFolders.forEach((item, idx) => {
    const f = migrateFolderItem(item, idx);
    if (f) folders.push(f);
  });

  const rawWorkspaces = Array.isArray(next.workspaces) ? next.workspaces : [];
  const workspaces: Workspace[] = [];
  for (const item of rawWorkspaces) {
    const w = migrateWorkspaceItem(item);
    if (w) workspaces.push(w);
  }

  let tabs: TabState[] = Array.isArray(next.tabs)
    ? next.tabs.map(migrateTabItem).filter((t): t is TabState => t !== null)
    : [];
  let activeTabId: string | null =
    typeof next.activeTabId === "string" && tabs.some((t) => t.id === next.activeTabId)
      ? next.activeTabId
      : tabs[0]?.id ?? null;
  let activeWorkspaceId: string | null =
    typeof next.activeWorkspaceId === "string" &&
    workspaces.some((w) => w.id === next.activeWorkspaceId)
      ? next.activeWorkspaceId
      : null;

  // If upgrading from <4 and there was an active comparison/navigation session
  // with no tabs yet, create one tab in a workspace named "Restored", keeping
  // comparisonStack as that tab's navigation history (not separate tabs).
  if (fromVersion < 4 && tabs.length === 0 && nav.stack.length > 0 && nav.index >= 0) {
    const activeDesc = nav.stack[nav.index];
    if (activeDesc) {
      const now = Date.now();
      const tabId = `tab_restored_${now.toString(36)}`;
      const restoredTab: TabState = {
        id: tabId,
        sessionId: activeDesc.id,
        pinned: false,
        dirty: false,
        navigation: nav,
        title: deriveSessionName(activeDesc),
      };
      tabs = [restoredTab];
      activeTabId = tabId;

      if (workspaces.length === 0) {
        const wsId = `ws_restored_${now.toString(36)}`;
        workspaces.push({
          id: wsId,
          name: "Restored",
          tabs: [{ ...restoredTab, navigation: { stack: nav.stack.map((d) => ({ ...d })), index: nav.index } }],
          activeTabId: tabId,
          tabState: activeDesc.options ? { [tabId]: sanitizeViewState(activeDesc.options) } : {},
          createdAt: now,
          updatedAt: now,
        });
        activeWorkspaceId = wsId;
      }
    }
  }

  next.version = APP_STORE_VERSION;
  next.theme = normalizeTheme(next.theme);
  next.fontSize = normalizeFontSize(next.fontSize);
  next.sessions = sessions;
  next.folders = folders;
  next.workspaces = workspaces;
  next.activeWorkspaceId = activeWorkspaceId;
  next.tabs = tabs;
  next.activeTabId = activeTabId;
  next.autoRestore = typeof next.autoRestore === "boolean" ? next.autoRestore : true;

  return next;
}

/**
 * Direct v1 -> v2 spec helper matching issue #5's `migrateV1ToV2` contract.
 * Returns the canonical `PersistedStateV2` projection while preserving unknown fields.
 */
export function migrateV1ToV2(persisted: unknown): PersistedStateV2 & Record<string, unknown> {
  const migrated = migrateAppState(persisted, 1);
  return {
    ...migrated,
    version: 2,
    theme: migrated.theme as ThemePreference,
    fontSize: migrated.fontSize as number,
    sessions: migrated.sessions as SessionRecord[],
    folders: migrated.folders as SessionFolder[],
    workspaces: migrated.workspaces as Workspace[],
    activeWorkspaceId: migrated.activeWorkspaceId as string | null,
    autoRestore: migrated.autoRestore as boolean,
  };
}

export interface SafeMigrationResult {
  state: Record<string, unknown>;
  failed: boolean;
  notice: string | null;
}

/**
 * Run `migrateAppState` inside a safety net: if migration throws for any
 * reason, copy the raw payload to `backupKey` in storage and return a clean
 * default state with a user-visible notice.
 */
export function safeMigrateAppState(
  persisted: unknown,
  fromVersion: number,
  writeBackup?: (backupKey: string, raw: string) => void
): SafeMigrationResult {
  try {
    const state = migrateAppState(persisted, fromVersion);
    return { state, failed: false, notice: null };
  } catch {
    if (writeBackup) {
      try {
        const serialized =
          typeof persisted === "string"
            ? persisted
            : JSON.stringify({ version: fromVersion, state: persisted });
        writeBackup(BACKUP_KEY, serialized);
      } catch {
        try {
          writeBackup(BACKUP_KEY, String(persisted));
        } catch {
          // Best-effort backup; never crash during recovery.
        }
      }
    }
    return {
      state: cleanDefaultPersistedState(),
      failed: true,
      notice:
        "Previous session data could not be migrated and was backed up. Started with a clean workspace.",
    };
  }
}
