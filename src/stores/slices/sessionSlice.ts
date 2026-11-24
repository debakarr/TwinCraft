import type { StateCreator } from "zustand";
import {
  deriveSessionName,
  hydrateDescriptorFormat,
  legacyFrameToDescriptor,
  sanitizeViewState,
  type SessionFolder,
  type SessionRecord,
  type TabState,
} from "@/lib/sessions";
import type { NavigationState, SessionDescriptor, ViewKind } from "@/lib/views";
import type { Session } from "@/types";

export interface CreateSessionRecordOptions {
  name?: string;
  viewState?: Record<string, unknown>;
  locked?: boolean;
  tags?: string[];
  folderId?: string | null;
}

export interface SessionSlice {
  sessions: SessionRecord[];
  folders: SessionFolder[];

  createSessionRecord: (
    descriptor: SessionDescriptor,
    opts?: CreateSessionRecordOptions
  ) => SessionRecord;
  saveCurrentAsSession: (
    name?: string,
    opts?: { folderId?: string | null; tags?: string[] }
  ) => SessionRecord | null;
  /** Backwards-compatible wrapper accepting either a SessionRecord or legacy Session. */
  addSession: (s: Session | SessionRecord) => void;
  removeSession: (id: string) => void;
  updateSession: (id: string, patch: Partial<Session> & Partial<SessionRecord>) => void;
  renameSession: (id: string, name: string) => void;
  duplicateSession: (id: string) => SessionRecord | null;
  setSessionLocked: (id: string, locked: boolean) => void;
  addSessionTag: (id: string, tag: string) => void;
  removeSessionTag: (id: string, tag: string) => void;
  moveSessionToFolder: (id: string, folderId: string | null) => void;
  importSessions: (records: SessionRecord[], folders?: SessionFolder[]) => void;
  applyRemoteSessionRecord: (record: SessionRecord) => void;
  applyRemoteSessionDelete: (id: string, updatedAt: number) => void;

  createFolder: (name: string, parentId?: string | null) => SessionFolder;
  renameFolder: (id: string, name: string) => void;
  deleteFolder: (id: string) => void;
}

interface SessionSliceDeps {
  tabs: TabState[];
  activeTabId: string | null;
  navigation: NavigationState;
}

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function isSessionRecord(s: Session | SessionRecord): s is SessionRecord {
  return "descriptor" in s && typeof s.descriptor === "object" && s.descriptor !== null;
}

function fromLegacySession(s: Session): SessionRecord {
  const descriptor = legacyFrameToDescriptor(
    s.type as ViewKind,
    {
      left: s.left_path,
      right: s.right_path,
      base: s.base_path,
    },
    `desc_${s.id}`,
    s.created
  );
  return {
    id: s.id,
    name: s.name || deriveSessionName(descriptor),
    descriptor,
    viewState: {},
    locked: false,
    tags: [],
    folderId: null,
    createdAt: s.created,
    updatedAt: s.modified,
  };
}

function patchDescriptorLock(desc: SessionDescriptor, locked: boolean): SessionDescriptor {
  if (locked) return { ...desc, readOnly: true };
  const next = { ...desc };
  delete next.readOnly;
  return next;
}

export const createSessionSlice: StateCreator<
  SessionSlice & SessionSliceDeps,
  [],
  [],
  SessionSlice
> = (set, get) => ({
  sessions: [],
  folders: [],

  createSessionRecord: (descriptor, opts) => {
    const now = Date.now();
    const hydrated = hydrateDescriptorFormat(descriptor);
    const locked = opts?.locked ?? Boolean(hydrated.readOnly);
    const viewState = sanitizeViewState(opts?.viewState ?? hydrated.options ?? {});
    const cleanDesc: SessionDescriptor = {
      ...patchDescriptorLock(hydrated, locked),
      ...(Object.keys(viewState).length > 0 ? { options: viewState } : {}),
    };
    const record: SessionRecord = {
      id: nextId("rec"),
      name: opts?.name?.trim() || deriveSessionName(cleanDesc),
      descriptor: cleanDesc,
      viewState,
      locked,
      tags: (opts?.tags ?? []).map((t) => t.trim()).filter(Boolean),
      folderId: opts?.folderId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    set((state) => ({
      sessions: [record, ...state.sessions],
    }));
    return record;
  },

  saveCurrentAsSession: (name, opts) => {
    const state = get();
    const nav = state.navigation;
    const current = nav.index >= 0 && nav.index < nav.stack.length ? nav.stack[nav.index] : null;
    if (!current) return null;
    const activeTab = state.tabs.find((t) => t.id === state.activeTabId);
    const record = get().createSessionRecord(current, {
      name: name?.trim() || deriveSessionName(current),
      viewState: current.options,
      locked: Boolean(current.readOnly),
      folderId: opts?.folderId ?? null,
      tags: opts?.tags ?? [],
    });
    // Link active tab to the newly saved session record so future viewState/lock changes sync.
    if (activeTab) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === activeTab.id ? { ...t, sessionId: record.id, title: record.name } : t
        ),
      }));
    }
    return record;
  },

  addSession: (s) => {
    const record = isSessionRecord(s) ? s : fromLegacySession(s);
    set((state) => ({
      sessions: [record, ...state.sessions.filter((existing) => existing.id !== record.id)],
    }));
  },

  removeSession: (id) =>
    set((state) => ({
      sessions: state.sessions.filter((s) => s.id !== id),
    })),

  updateSession: (id, patch) =>
    set((state) => ({
      sessions: state.sessions.map((s) => {
        if (s.id !== id) return s;
        const nextViewState =
          patch.viewState !== undefined ? sanitizeViewState(patch.viewState) : s.viewState;
        const nextLocked = patch.locked !== undefined ? Boolean(patch.locked) : s.locked;
        const nextDesc = patch.descriptor
          ? patchDescriptorLock(hydrateDescriptorFormat(patch.descriptor), nextLocked)
          : patch.locked !== undefined
            ? patchDescriptorLock(s.descriptor, nextLocked)
            : s.descriptor;
        return {
          ...s,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
          ...(patch.folderId !== undefined ? { folderId: patch.folderId } : {}),
          descriptor: nextDesc,
          viewState: nextViewState,
          locked: nextLocked,
          updatedAt: Date.now(),
        };
      }),
    })),

  renameSession: (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === id ? { ...s, name: trimmed, updatedAt: Date.now() } : s
      ),
      tabs: state.tabs.map((t) => (t.sessionId === id ? { ...t, title: trimmed } : t)),
    }));
  },

  duplicateSession: (id) => {
    const src = get().sessions.find((s) => s.id === id);
    if (!src) return null;
    const now = Date.now();
    const copy: SessionRecord = {
      ...src,
      id: nextId("rec"),
      name: `${src.name} (Copy)`,
      descriptor: {
        ...src.descriptor,
        id: nextId("sess"),
        inputs: { ...src.descriptor.inputs },
        options: src.descriptor.options ? { ...src.descriptor.options } : undefined,
        createdAt: now,
      },
      viewState: { ...src.viewState },
      tags: [...src.tags],
      createdAt: now,
      updatedAt: now,
    };
    set((state) => ({ sessions: [copy, ...state.sessions] }));
    return copy;
  },

  setSessionLocked: (id, locked) =>
    set((state) => {
      const now = Date.now();
      const sessions = state.sessions.map((s) =>
        s.id === id
          ? {
              ...s,
              locked,
              descriptor: patchDescriptorLock(s.descriptor, locked),
              updatedAt: now,
            }
          : s
      );

      // Propagate lock state into any open tab referencing this session.
      const tabs = state.tabs.map((t) => {
        if (t.sessionId !== id || !t.navigation) return t;
        const nextStack = t.navigation.stack.map((d, idx) =>
          idx === t.navigation!.index ? patchDescriptorLock(d, locked) : d
        );
        return { ...t, navigation: { ...t.navigation, stack: nextStack } };
      });

      const activeTab = tabs.find((t) => t.id === state.activeTabId);
      const navigation =
        activeTab && activeTab.sessionId === id && activeTab.navigation
          ? activeTab.navigation
          : state.navigation;

      return { sessions, tabs, navigation };
    }),

  addSessionTag: (id, tag) => {
    const clean = tag.trim();
    if (!clean) return;
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === id && !s.tags.includes(clean)
          ? { ...s, tags: [...s.tags, clean], updatedAt: Date.now() }
          : s
      ),
    }));
  },

  removeSessionTag: (id, tag) =>
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === id
          ? { ...s, tags: s.tags.filter((t) => t !== tag), updatedAt: Date.now() }
          : s
      ),
    })),

  moveSessionToFolder: (id, folderId) =>
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === id ? { ...s, folderId, updatedAt: Date.now() } : s
      ),
    })),

  importSessions: (records, folders = []) =>
    set((state) => {
      const existingFolderIds = new Set(state.folders.map((f) => f.id));
      const mergedFolders = [
        ...state.folders,
        ...folders.filter((f) => !existingFolderIds.has(f.id)),
      ];
      const byId = new Map(state.sessions.map((s) => [s.id, s]));
      for (const rec of records) {
        const current = byId.get(rec.id);
        if (!current || rec.updatedAt >= current.updatedAt) {
          byId.set(rec.id, rec);
        }
      }
      return {
        folders: mergedFolders,
        sessions: [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt),
      };
    }),

  applyRemoteSessionRecord: (record) =>
    set((state) => {
      const idx = state.sessions.findIndex((s) => s.id === record.id);
      if (idx === -1) {
        return { sessions: [record, ...state.sessions] };
      }
      // Last-writer-wins on individual record updatedAt.
      if (record.updatedAt <= state.sessions[idx].updatedAt) return {};
      const next = state.sessions.slice();
      next[idx] = record;
      return { sessions: next };
    }),

  applyRemoteSessionDelete: (id, updatedAt) =>
    set((state) => {
      const existing = state.sessions.find((s) => s.id === id);
      if (!existing || existing.updatedAt > updatedAt) return {};
      return { sessions: state.sessions.filter((s) => s.id !== id) };
    }),

  createFolder: (name, parentId = null) => {
    const existing = get().folders;
    const siblings = existing.filter((f) => f.parentId === parentId);
    const folder: SessionFolder = {
      id: nextId("fld"),
      name: name.trim() || "New Folder",
      parentId,
      order: siblings.length,
    };
    set((state) => ({ folders: [...state.folders, folder] }));
    return folder;
  },

  renameFolder: (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    set((state) => ({
      folders: state.folders.map((f) => (f.id === id ? { ...f, name: trimmed } : f)),
    }));
  },

  deleteFolder: (id) =>
    set((state) => {
      const target = state.folders.find((f) => f.id === id);
      const fallbackParent = target?.parentId ?? null;
      return {
        folders: state.folders
          .filter((f) => f.id !== id)
          .map((f) => (f.parentId === id ? { ...f, parentId: fallbackParent } : f)),
        sessions: state.sessions.map((s) =>
          s.folderId === id ? { ...s, folderId: fallbackParent, updatedAt: Date.now() } : s
        ),
      };
    }),
});
