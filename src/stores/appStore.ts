import { create } from "zustand";
import { persist, createJSONStorage, type StateStorage } from "zustand/middleware";
import type {
  Theme,
  Session,
  ComparisonType,
  FolderDisplayFilter,
  FolderCompareOptions,
  FolderCompareResult,
  TextCompareOptions,
} from "@/types";
import { defaultFolderOptions } from "@/lib/folderOps";
import {
  DEFAULT_RULES,
  fromTextOptions,
  mergeRules,
  type ComparisonRules,
} from "@/lib/compare";
import { resolveFormat } from "@/lib/formats";
import {
  createSession,
  INPUT_SLOTS,
  makeSessionInput,
  type InputSlot,
  type NavigationState,
  type SessionDescriptor,
  type SessionInput,
  type ViewKind,
} from "@/lib/views";

interface FolderCache {
  key: string;
  result: FolderCompareResult;
}

interface AppState {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (t: Theme) => void;

  sessions: Session[];
  addSession: (s: Session) => void;
  removeSession: (id: string) => void;
  updateSession: (id: string, patch: Partial<Session>) => void;

  navigation: NavigationState;
  openSession: (descriptor: SessionDescriptor) => void;
  updateActiveSession: (patch: Partial<SessionDescriptor>) => void;
  closeSession: () => void;
  goBack: () => void;
  goForward: () => void;

  /** @deprecated Derived from `navigation`. Use `navigation` + `openSession` instead. */
  activeComparison: ComparisonType | null;
  /** @deprecated Derived from `navigation`. */
  activeParams: { left: string; right: string; base?: string } | null;
  /** @deprecated Derived from `navigation`. */
  comparisonStack: Array<{ type: ComparisonType; params: { left: string; right: string; base?: string } }>;
  /** @deprecated Use `openSession` instead. */
  openComparison: (type: ComparisonType, params: { left: string; right: string; base?: string }) => void;
  /** @deprecated Use `closeSession` instead. */
  closeComparison: () => void;

  fontSize: number;
  setFontSize: (n: number) => void;

  comparisonRules: ComparisonRules;
  setComparisonRules: (r: ComparisonRules) => void;

  // Folder Compare UI state — lives in the store so navigating into a file
  // and Back preserves the display filter, options, expansion and excludes.
  folderDisplayFilter: FolderDisplayFilter;
  setFolderDisplayFilter: (f: FolderDisplayFilter) => void;
  folderOptions: FolderCompareOptions;
  setFolderOptions: (o: FolderCompareOptions) => void;
  folderExpanded: Set<string>;
  setFolderExpanded: (s: Set<string>) => void;
  folderExcluded: Set<string>;
  setFolderExcluded: (s: Set<string>) => void;
  folderCache: FolderCache | null;
  setFolderCache: (c: FolderCache | null) => void;
}

/** Sessions whose picked files are kept in browser storage across restarts. */
const RETAINED_SESSIONS = 20;

export const EMPTY_NAVIGATION: NavigationState = { stack: [], index: -1 };

export function activeSessionOf(nav: NavigationState): SessionDescriptor | null {
  if (nav.index < 0 || nav.index >= nav.stack.length) return null;
  return nav.stack[nav.index] ?? null;
}

function descriptorToLegacyParams(
  desc: SessionDescriptor
): { left: string; right: string; base?: string } {
  return {
    left: desc.inputs.left?.path ?? "",
    right: desc.inputs.right?.path ?? "",
    ...(desc.inputs.base?.path ? { base: desc.inputs.base.path } : {}),
  };
}

function legacyDerived(nav: NavigationState): Pick<
  AppState,
  "activeComparison" | "activeParams" | "comparisonStack"
> {
  const current = activeSessionOf(nav);
  const backFrames =
    nav.index > 0
      ? nav.stack.slice(0, nav.index).map((d) => ({
          type: d.view,
          params: descriptorToLegacyParams(d),
        }))
      : [];
  return {
    activeComparison: current ? current.view : null,
    activeParams: current ? descriptorToLegacyParams(current) : null,
    comparisonStack: backFrames,
  };
}

function legacyFrameToDescriptor(
  type: ViewKind,
  params: { left?: string; right?: string; base?: string }
): SessionDescriptor {
  const isFolder = type === "folder" || type === "folder-merge" || type === "sync";
  const kind = isFolder ? "folder" : "file";
  const inputs: Partial<Record<InputSlot, SessionInput>> = {};
  if (params.left) inputs.left = makeSessionInput("left", params.left, undefined, kind);
  if (params.right) inputs.right = makeSessionInput("right", params.right, undefined, kind);
  if (params.base) inputs.base = makeSessionInput("base", params.base, undefined, kind);

  const primaryPath = params.left || params.right || params.base || "";
  const formatId = !isFolder && primaryPath ? resolveFormat({ path: makeSessionInput("left", primaryPath).displayName }).id : undefined;

  return {
    id: `migrated_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    view: type,
    inputs,
    ...(formatId ? { formatId } : {}),
    createdAt: Date.now(),
  };
}

function hydrateDescriptorFormat(desc: SessionDescriptor): SessionDescriptor {
  const isFolder = desc.view === "folder" || desc.view === "folder-merge" || desc.view === "sync";
  if (isFolder || desc.formatId) return desc;
  const primary = desc.inputs.left ?? desc.inputs.right ?? desc.inputs.base;
  if (!primary?.path) return desc;
  const fmt = resolveFormat({ path: primary.displayName || primary.path });
  return { ...desc, formatId: fmt.id };
}

/**
 * Every stored-file key the persisted state can still reach: the navigation
 * stack (active, Back, and Forward history) and the most recent sessions.
 * Anything else in the file store is garbage (see pruneFileStore).
 */
export function referencedFileKeys(
  s: {
    navigation?: NavigationState;
    activeParams?: { left: string; right: string; base?: string } | null;
    comparisonStack?: Array<{ type: ComparisonType; params: { left: string; right: string; base?: string } }>;
    sessions: Session[];
  }
): string[] {
  const keys: Array<string | undefined> = [];
  if (s.navigation) {
    for (const desc of s.navigation.stack) {
      for (const slot of INPUT_SLOTS) {
        keys.push(desc.inputs[slot]?.path);
      }
    }
  }
  const addParams = (p: { left: string; right: string; base?: string } | null | undefined) => {
    if (p) keys.push(p.left, p.right, p.base);
  };
  addParams(s.activeParams);
  if (s.comparisonStack) {
    for (const frame of s.comparisonStack) addParams(frame.params);
  }
  for (const sess of s.sessions.slice(0, RETAINED_SESSIONS)) {
    keys.push(sess.left_path, sess.right_path, sess.base_path);
  }
  return keys.filter((k): k is string => !!k);
}

export const APP_STORE_VERSION = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLegacyParams(
  value: unknown
): value is { left?: string; right?: string; base?: string } {
  return isRecord(value);
}

function isDescriptorLike(value: unknown): value is SessionDescriptor {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.view === "string" &&
    isRecord(value.inputs)
  );
}

/**
 * Migrate persisted store payloads across versions without silently dropping
 * unknown fields.
 */
export function migrateAppState(
  persisted: unknown,
  fromVersion: number
): Record<string, unknown> {
  if (!isRecord(persisted)) return {};
  const next: Record<string, unknown> = { ...persisted };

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

  if (fromVersion < 3) {
    const stack: SessionDescriptor[] = [];

    if (isRecord(next.navigation) && Array.isArray(next.navigation.stack)) {
      for (const item of next.navigation.stack) {
        if (isDescriptorLike(item)) stack.push(hydrateDescriptorFormat(item));
      }
      const rawIdx = typeof next.navigation.index === "number" ? next.navigation.index : stack.length - 1;
      const index = stack.length === 0 ? -1 : Math.max(0, Math.min(stack.length - 1, rawIdx));
      const nav: NavigationState = { stack, index };
      next.navigation = nav;
      Object.assign(next, legacyDerived(nav));
    } else {
      if (Array.isArray(next.comparisonStack)) {
        for (const frame of next.comparisonStack) {
          if (isRecord(frame) && typeof frame.type === "string" && isLegacyParams(frame.params)) {
            stack.push(legacyFrameToDescriptor(frame.type as ViewKind, frame.params));
          }
        }
      }
      if (typeof next.activeComparison === "string" && isLegacyParams(next.activeParams)) {
        stack.push(legacyFrameToDescriptor(next.activeComparison as ViewKind, next.activeParams));
      }
      const nav: NavigationState = {
        stack,
        index: stack.length > 0 ? stack.length - 1 : -1,
      };
      next.navigation = nav;
      Object.assign(next, legacyDerived(nav));
    }
  } else if (isRecord(next.navigation) && Array.isArray(next.navigation.stack)) {
    const stack = next.navigation.stack
      .filter(isDescriptorLike)
      .map(hydrateDescriptorFormat);
    const rawIdx = typeof next.navigation.index === "number" ? next.navigation.index : stack.length - 1;
    const index = stack.length === 0 ? -1 : Math.max(0, Math.min(stack.length - 1, rawIdx));
    const nav: NavigationState = { stack, index };
    next.navigation = nav;
    Object.assign(next, legacyDerived(nav));
  }

  return next;
}

function createSafeStorage(): StateStorage {
  if (
    typeof globalThis !== "undefined" &&
    typeof globalThis.localStorage !== "undefined" &&
    typeof globalThis.localStorage.getItem === "function" &&
    typeof globalThis.localStorage.setItem === "function"
  ) {
    return globalThis.localStorage;
  }
  const mem = new Map<string, string>();
  return {
    getItem: (name) => mem.get(name) ?? null,
    setItem: (name, value) => {
      mem.set(name, value);
    },
    removeItem: (name) => {
      mem.delete(name);
    },
  };
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      theme: "light",
      toggleTheme: () => set((s) => ({ theme: s.theme === "light" ? "dark" : "light" })),
      setTheme: (t) => set({ theme: t }),

      sessions: [],
      addSession: (s) => set((state) => ({ sessions: [s, ...state.sessions].slice(0, 100) })),
      removeSession: (id) => set((state) => ({ sessions: state.sessions.filter((s) => s.id !== id) })),
      updateSession: (id, patch) =>
        set((state) => ({
          sessions: state.sessions.map((s) => (s.id === id ? { ...s, ...patch, modified: Date.now() } : s)),
        })),

      navigation: EMPTY_NAVIGATION,
      activeComparison: null,
      activeParams: null,
      comparisonStack: [],
      openSession: (descriptor) =>
        set((state) => {
          const hydrated = hydrateDescriptorFormat(descriptor);
          const baseStack =
            state.navigation.index >= 0
              ? state.navigation.stack.slice(0, state.navigation.index + 1)
              : [];
          const nextStack = [...baseStack, hydrated];
          const navigation: NavigationState = {
            stack: nextStack,
            index: nextStack.length - 1,
          };
          return { navigation, ...legacyDerived(navigation) };
        }),
      updateActiveSession: (patch) =>
        set((state) => {
          const { stack, index } = state.navigation;
          if (index < 0 || index >= stack.length) return {};
          const current = stack[index];
          const updated: SessionDescriptor = {
            ...current,
            ...patch,
            inputs: patch.inputs ? { ...patch.inputs } : current.inputs,
            options: patch.options
              ? { ...(current.options ?? {}), ...patch.options }
              : current.options,
          };
          const nextStack = stack.slice();
          nextStack[index] = updated;
          const navigation: NavigationState = { stack: nextStack, index };
          return { navigation, ...legacyDerived(navigation) };
        }),
      closeSession: () =>
        set({
          navigation: EMPTY_NAVIGATION,
          ...legacyDerived(EMPTY_NAVIGATION),
        }),
      goBack: () =>
        set((state) => {
          const { stack, index } = state.navigation;
          if (index <= 0) {
            return {
              navigation: EMPTY_NAVIGATION,
              ...legacyDerived(EMPTY_NAVIGATION),
            };
          }
          const navigation: NavigationState = { stack, index: index - 1 };
          return { navigation, ...legacyDerived(navigation) };
        }),
      goForward: () =>
        set((state) => {
          const { stack, index } = state.navigation;
          if (index < 0 || index >= stack.length - 1) return {};
          const navigation: NavigationState = { stack, index: index + 1 };
          return { navigation, ...legacyDerived(navigation) };
        }),
      openComparison: (type, params) =>
        set((state) => {
          const isFolder = type === "folder" || type === "folder-merge" || type === "sync";
          const kind = isFolder ? "folder" : "file";
          const inputs: Partial<Record<InputSlot, SessionInput>> = {};
          if (params.left) inputs.left = makeSessionInput("left", params.left, undefined, kind);
          if (params.right) inputs.right = makeSessionInput("right", params.right, undefined, kind);
          if (params.base) inputs.base = makeSessionInput("base", params.base, undefined, kind);
          const descriptor = createSession(inputs, { view: type });
          const baseStack =
            state.navigation.index >= 0
              ? state.navigation.stack.slice(0, state.navigation.index + 1)
              : [];
          const nextStack = [...baseStack, descriptor];
          const navigation: NavigationState = {
            stack: nextStack,
            index: nextStack.length - 1,
          };
          return { navigation, ...legacyDerived(navigation) };
        }),
      closeComparison: () =>
        set({
          navigation: EMPTY_NAVIGATION,
          ...legacyDerived(EMPTY_NAVIGATION),
        }),

      fontSize: 14,
      setFontSize: (n) => set({ fontSize: Math.max(8, Math.min(32, n)) }),

      comparisonRules: mergeRules(DEFAULT_RULES),
      setComparisonRules: (r) => set({ comparisonRules: r }),

      folderDisplayFilter: "all",
      setFolderDisplayFilter: (f) => set({ folderDisplayFilter: f }),
      folderOptions: defaultFolderOptions,
      setFolderOptions: (o) => set({ folderOptions: o }),
      folderExpanded: new Set<string>(),
      setFolderExpanded: (s) => set({ folderExpanded: s }),
      folderExcluded: new Set<string>(),
      setFolderExcluded: (s) => set({ folderExcluded: s }),
      folderCache: null,
      setFolderCache: (c) => set({ folderCache: c }),
    }),
    {
      name: "beyond-compare-store",
      storage: createJSONStorage(() => createSafeStorage()),
      // Bump when the persisted shape changes, and handle the old shape in
      // `migrate` — otherwise an update can crash on users' stored state.
      version: APP_STORE_VERSION,
      migrate: (persisted, version) =>
        migrateAppState(persisted, version) as unknown as AppState,
      // Routing (active view + Back stack) is persisted alongside the
      // session list so a page reload restores the working comparison.
      // This pairs with the IndexedDB-backed fileStore: the mem:// keys in
      // these params are rehydrated on boot (see main.tsx). If a key still
      // can't be resolved, the views show a "pick again" recovery banner
      // instead of a dead error.
      partialize: (s) => ({
        theme: s.theme,
        sessions: s.sessions,
        fontSize: s.fontSize,
        comparisonRules: s.comparisonRules,
        navigation: s.navigation,
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        const nav = state.navigation ?? EMPTY_NAVIGATION;
        const hydratedStack = nav.stack.map(hydrateDescriptorFormat);
        const index =
          hydratedStack.length === 0
            ? -1
            : Math.max(0, Math.min(hydratedStack.length - 1, nav.index));
        const normalized: NavigationState = { stack: hydratedStack, index };
        state.navigation = normalized;
        Object.assign(state, legacyDerived(normalized));
      },
    }
  )
);
