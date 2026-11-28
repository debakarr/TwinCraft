import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  AppWindow,
  ArchiveRestore,
  ArrowDownUp,
  Code2,
  Download,
  ExternalLink,
  Eye,
  FileCheck,
  FileCode,
  Folder,
  Keyboard,
  Package,
  Palette,
  PenLine,
  Power,
  RotateCcw,
  Search,
  Shield,
  Sliders,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import {
  cloneSettingValue,
  resolveSettingWithSource,
  searchSettings,
  SETTINGS_CATEGORIES,
  settingsRegistry,
  SettingsValidationError,
  settingValuesEqual,
  t,
  validateSettingValue,
  type MatchSpan,
  type SettingDefinition,
  type SettingsCategoryId,
} from "@/lib/settings";
import { contrastRatio } from "@/lib/settings/contrast";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { resetAllLayouts } from "@/stores/layoutStore";
import { useSettingsStore, type SettingsUpdateEntry } from "@/stores/settingsStore";
import type { ViewKind } from "@/lib/views";
import { SettingControl } from "./SettingControl";
import { ImportExportPanel } from "./ImportExportPanel";
import { KeybindingsPanel } from "@/components/commands";
import { useLocale } from "@/lib/i18n";

type ActiveTab = SettingsCategoryId | "import-export";
type EditScope = "global" | "view" | "session";

interface DraftState {
  global: Record<string, unknown>;
  byView: Record<string, Record<string, unknown>>;
  session: Record<string, unknown>;
}

interface PendingResetConfirm {
  kind: "category" | "view" | "all" | "layouts";
  summary: string;
}

const CATEGORY_ICONS: Record<string, React.ComponentType<{ size?: number; className?: string }>> = {
  Power,
  AppWindow,
  Palette,
  Folder,
  FileCode,
  PenLine,
  ArrowDownUp,
  ArchiveRestore,
  FileCheck,
  Package,
  Keyboard,
  ExternalLink,
  Shield,
  Sliders,
};

function HighlightedText({ text, spans }: { text: string; spans: readonly MatchSpan[] }) {
  if (!spans || spans.length === 0) return <>{text}</>;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (s.start > cursor) {
      nodes.push(<span key={`t-${i}`}>{text.slice(cursor, s.start)}</span>);
    }
    nodes.push(
      <mark key={`m-${i}`} className="rounded bg-amber-200/80 px-0.5 text-dv-text dark:bg-amber-600/40">
        {text.slice(s.start, s.end)}
      </mark>
    );
    cursor = s.end;
  }
  if (cursor < text.length) {
    nodes.push(<span key="tail">{text.slice(cursor)}</span>);
  }
  return <>{nodes}</>;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.offsetParent !== null || el.getBoundingClientRect().width > 0
  );
}

function extractSessionSettings(options: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!options || typeof options.settings !== "object" || options.settings === null || Array.isArray(options.settings)) {
    return {};
  }
  return cloneSettingValue(options.settings as Record<string, unknown>);
}

export interface SettingsDialogProps {
  /** Optional custom definitions list (primarily for tests/benchmarks). */
  definitions?: readonly SettingDefinition[];
}

export function SettingsDialog({ definitions }: SettingsDialogProps = {}) {
  useLocale();
  const open = useSettingsStore((s) => s.dialogOpen);
  const dialogSection = useSettingsStore((s) => s.dialogSection);
  const dialogViewScope = useSettingsStore((s) => s.dialogViewScope);
  const dialogInitialScope = useSettingsStore((s) => s.dialogInitialScope);
  const storeGlobal = useSettingsStore((s) => s.global);
  const storeByView = useSettingsStore((s) => s.byView);
  const warnings = useSettingsStore((s) => s.warnings);
  const hasBackup = useSettingsStore((s) => s.hasBackup);
  const pendingRestartIds = useSettingsStore((s) => s.pendingRestartIds);

  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const setDialogSection = useSettingsStore((s) => s.setDialogSection);
  const setMany = useSettingsStore((s) => s.setMany);
  const setPreviewOverrides = useSettingsStore((s) => s.setPreviewOverrides);
  const dismissWarnings = useSettingsStore((s) => s.dismissWarnings);
  const dismissRestartPrompt = useSettingsStore((s) => s.dismissRestartPrompt);
  const restoreBackup = useSettingsStore((s) => s.restoreBackup);
  const copySessionOverridesToViewDefaults = useSettingsStore(
    (s) => s.copySessionOverridesToViewDefaults
  );

  const navigation = useAppStore((s) => s.navigation);
  const updateActiveSession = useAppStore((s) => s.updateActiveSession);
  const activeSession = activeSessionOf(navigation);
  const activeView: ViewKind | null = dialogViewScope ?? activeSession?.view ?? null;

  const defs = useMemo(() => definitions ?? settingsRegistry.list(), [definitions]);
  const defById = useMemo(() => new Map(defs.map((d) => [d.id, d])), [defs]);

  const [activeTab, setActiveTab] = useState<ActiveTab>(dialogSection);
  const [editScope, setEditScope] = useState<EditScope>("global");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [livePreview, setLivePreview] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeSearchIdx, setActiveSearchIdx] = useState(0);
  const [resetMenuOpen, setResetMenuOpen] = useState(false);
  const [pendingReset, setPendingReset] = useState<PendingResetConfirm | null>(null);
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonEditing, setJsonEditing] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  const [draft, setDraft] = useState<DraftState>(() => ({
    global: cloneSettingValue(storeGlobal),
    byView: cloneSettingValue(storeByView),
    session: extractSessionSettings(activeSession?.options),
  }));
  const [undoSnapshot, setUndoSnapshot] = useState<DraftState | null>(null);
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});

  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const syncDraftFromStores = useCallback(() => {
    const st = useSettingsStore.getState();
    const sess = activeSessionOf(useAppStore.getState().navigation);
    setDraft({
      global: cloneSettingValue(st.global),
      byView: cloneSettingValue(st.byView),
      session: extractSessionSettings(sess?.options),
    });
    setValidationErrors({});
  }, []);

  // Re-initialize draft & capture trigger focus only on closed -> open transition.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setActiveTab(dialogSection);
    setEditScope(
      dialogInitialScope === "session" && activeSession
        ? "session"
        : dialogInitialScope === "view" && activeView
          ? "view"
          : "global"
    );
    setSearchQuery("");
    setActiveSearchIdx(0);
    setUndoSnapshot(null);
    setPendingReset(null);
    setResetMenuOpen(false);
    setJsonMode(false);
    setJsonEditing(false);
    setJsonError(null);
    setCopiedNotice(null);
    syncDraftFromStores();

    // Focus search input after paint.
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  }, [open, dialogSection, dialogInitialScope, activeSession, activeView, syncDraftFromStores]);

  // Follow external section changes (e.g. deep link while dialog is already open) without resetting draft.
  useEffect(() => {
    if (open) {
      setActiveTab(dialogSection);
    }
  }, [open, dialogSection]);

  // Restore focus when dialog closes.
  const handleClose = useCallback(() => {
    setPreviewOverrides(null);
    closeSettings();
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prev && typeof prev.focus === "function") {
      requestAnimationFrame(() => prev.focus());
    }
  }, [closeSettings, setPreviewOverrides]);

  // Live preview: push appearance draft values to store preview overrides while enabled.
  useEffect(() => {
    if (!open || !livePreview) {
      setPreviewOverrides(null);
      return;
    }
    const preview: Record<string, unknown> = {};
    for (const id of [
      "appearance.language",
      "appearance.theme",
      "appearance.accentColor",
      "appearance.density",
      "appearance.uiScale",
      "appearance.reducedMotion",
      "appearance.diffHighlightColor",
    ]) {
      if (!validationErrors[id] && id in draft.global) {
        preview[id] = draft.global[id];
      }
    }
    setPreviewOverrides(Object.keys(preview).length > 0 ? preview : null);
  }, [open, livePreview, draft.global, validationErrors, setPreviewOverrides]);

  // Focus trap + Escape handling
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pendingReset) {
          e.preventDefault();
          setPendingReset(null);
          return;
        }
        if (resetMenuOpen) {
          e.preventDefault();
          setResetMenuOpen(false);
          return;
        }
        e.preventDefault();
        handleClose();
        return;
      }

      if (e.key === "Tab" && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, pendingReset, resetMenuOpen, handleClose]);

  const savedSessionSettings = useMemo(
    () => extractSessionSettings(activeSession?.options),
    [activeSession?.options]
  );

  // Compute dirty count against committed store + session overrides.
  const dirtyCount = useMemo(() => {
    let count = 0;
    const allGlobalIds = new Set([...Object.keys(storeGlobal), ...Object.keys(draft.global)]);
    for (const id of allGlobalIds) {
      if (!settingValuesEqual(storeGlobal[id], draft.global[id])) count++;
    }
    const allViews = new Set([...Object.keys(storeByView), ...Object.keys(draft.byView)]);
    for (const v of allViews) {
      const a = storeByView[v] ?? {};
      const b = draft.byView[v] ?? {};
      const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const id of ids) {
        if (!settingValuesEqual(a[id], b[id])) count++;
      }
    }
    const allSessIds = new Set([
      ...Object.keys(savedSessionSettings),
      ...Object.keys(draft.session),
    ]);
    for (const id of allSessIds) {
      if (!settingValuesEqual(savedSessionSettings[id], draft.session[id])) count++;
    }
    return count;
  }, [storeGlobal, storeByView, savedSessionSettings, draft]);

  const invalidCount = Object.keys(validationErrors).length;

  // Modified count per category in current draft (compared to built-in default).
  const modifiedCountByCategory = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const def of defs) {
      const hasMod =
        (def.id in draft.global && !settingValuesEqual(draft.global[def.id], def.defaultValue)) ||
        (activeView && draft.byView[activeView] && def.id in draft.byView[activeView]) ||
        (def.id in draft.session && draft.session[def.id] !== undefined);
      if (hasMod) {
        counts[def.category] = (counts[def.category] ?? 0) + 1;
      }
    }
    return counts;
  }, [defs, draft, activeView]);

  // Search results (live across all definitions when searchQuery is non-empty).
  const searchHits = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const hits = searchSettings(defs, searchQuery);
    return showAdvanced ? hits : hits.filter((h) => !h.def.advanced);
  }, [defs, searchQuery, showAdvanced]);

  const hiddenAdvancedSearchCount = useMemo(() => {
    if (!searchQuery.trim() || showAdvanced) return 0;
    return searchSettings(defs, searchQuery).filter((h) => h.def.advanced).length;
  }, [defs, searchQuery, showAdvanced]);

  // Visible definitions for the active category when not searching.
  const categoryDefs = useMemo(() => {
    if (activeTab === "import-export") return [];
    return defs.filter((d) => d.category === activeTab);
  }, [defs, activeTab]);

  const visibleCategoryDefs = useMemo(
    () => (showAdvanced ? categoryDefs : categoryDefs.filter((d) => !d.advanced)),
    [categoryDefs, showAdvanced]
  );

  const hiddenAdvancedCategoryCount = categoryDefs.length - visibleCategoryDefs.length;

  // Keybinding map for conflict detection across all keybinding settings.
  const allKeybindings = useMemo(() => {
    const map = new Map<string, string>();
    for (const def of defs) {
      if (def.kind !== "keybinding") continue;
      const val = def.id in draft.global ? draft.global[def.id] : def.defaultValue;
      if (typeof val === "string" && val.length > 0) {
        map.set(def.id, val);
      }
    }
    return map;
  }, [defs, draft.global]);

  const resolveDraftRow = useCallback(
    (def: SettingDefinition): { value: unknown; isModified: boolean; source: string } => {
      // If there's currently an invalid draft value, return the raw draft value so the user can fix it.
      if (editScope === "session" && def.id in draft.session) {
        return { value: draft.session[def.id], isModified: true, source: "session" };
      }
      if (editScope === "view" && activeView && draft.byView[activeView] && def.id in draft.byView[activeView]) {
        return { value: draft.byView[activeView][def.id], isModified: true, source: "view" };
      }
      if (editScope === "global" && def.id in draft.global) {
        return {
          value: draft.global[def.id],
          isModified: !settingValuesEqual(draft.global[def.id], def.defaultValue),
          source: "global",
        };
      }
      try {
        const res = resolveSettingWithSource(
          def.id,
          {
            global: draft.global,
            byView: draft.byView,
            view: editScope !== "global" ? activeView ?? undefined : undefined,
            session: editScope === "session" ? draft.session : undefined,
          },
          def
        );
        return {
          value: res.value,
          isModified: res.source !== "default",
          source: res.source,
        };
      } catch {
        return { value: def.defaultValue, isModified: false, source: "default" };
      }
    },
    [draft, editScope, activeView]
  );

  const handleFieldChange = useCallback(
    (def: SettingDefinition, nextValue: unknown) => {
      // Validate value against schema; keep raw value in draft if invalid so inline error shows.
      let errMsg: string | null = null;
      let normalizedValue: unknown = nextValue;
      try {
        normalizedValue = validateSettingValue(def, nextValue);
      } catch (err) {
        if (err instanceof SettingsValidationError) {
          errMsg = t(err.messageKey, err.message, err.params);
        } else {
          errMsg = err instanceof Error ? err.message : String(err);
        }
      }

      setValidationErrors((prev) => {
        const next = { ...prev };
        if (errMsg) next[def.id] = errMsg;
        else delete next[def.id];
        return next;
      });

      const storeVal = errMsg ? nextValue : normalizedValue;
      setDraft((prev) => {
        if (editScope === "session" && def.scope !== "global") {
          return {
            ...prev,
            session: { ...prev.session, [def.id]: storeVal },
          };
        }
        if (editScope === "view" && activeView && def.scope !== "global") {
          const prevBucket = prev.byView[activeView] ?? {};
          return {
            ...prev,
            byView: {
              ...prev.byView,
              [activeView]: { ...prevBucket, [def.id]: storeVal },
            },
          };
        }
        const nextGlobal = { ...prev.global };
        if (!errMsg && settingValuesEqual(storeVal, def.defaultValue)) {
          delete nextGlobal[def.id];
        } else {
          nextGlobal[def.id] = storeVal;
        }
        return { ...prev, global: nextGlobal };
      });
    },
    [editScope, activeView]
  );

  const handleResetRow = useCallback(
    (def: SettingDefinition) => {
      setUndoSnapshot(cloneSettingValue(draft));
      setValidationErrors((prev) => {
        const next = { ...prev };
        delete next[def.id];
        return next;
      });
      setDraft((prev) => {
        if (editScope === "session") {
          const nextSess = { ...prev.session };
          delete nextSess[def.id];
          return { ...prev, session: nextSess };
        }
        if (editScope === "view" && activeView) {
          const nextByView = { ...prev.byView };
          if (nextByView[activeView]) {
            const copy = { ...nextByView[activeView] };
            delete copy[def.id];
            if (Object.keys(copy).length === 0) delete nextByView[activeView];
            else nextByView[activeView] = copy;
          }
          return { ...prev, byView: nextByView };
        }
        const nextGlobal = { ...prev.global };
        delete nextGlobal[def.id];
        return { ...prev, global: nextGlobal };
      });
    },
    [draft, editScope, activeView]
  );

  const executePendingReset = useCallback(() => {
    if (!pendingReset) return;
    if (pendingReset.kind === "layouts") {
      resetAllLayouts();
      setPendingReset(null);
      return;
    }
    setUndoSnapshot(cloneSettingValue(draft));
    setValidationErrors({});
    setDraft((prev) => {
      if (pendingReset.kind === "all") {
        return { global: {}, byView: {}, session: {} };
      }
      if (pendingReset.kind === "view" && activeView) {
        const nextByView = { ...prev.byView };
        delete nextByView[activeView];
        return { ...prev, byView: nextByView };
      }
      if (pendingReset.kind === "category" && activeTab !== "import-export") {
        const catIds = new Set(defs.filter((d) => d.category === activeTab).map((d) => d.id));
        const nextGlobal = { ...prev.global };
        const nextSession = { ...prev.session };
        const nextByView: Record<string, Record<string, unknown>> = {};
        for (const id of catIds) {
          delete nextGlobal[id];
          delete nextSession[id];
        }
        for (const [v, bucket] of Object.entries(prev.byView)) {
          const filtered: Record<string, unknown> = {};
          for (const [id, val] of Object.entries(bucket)) {
            if (!catIds.has(id)) filtered[id] = val;
          }
          if (Object.keys(filtered).length > 0) nextByView[v] = filtered;
        }
        return { global: nextGlobal, byView: nextByView, session: nextSession };
      }
      return prev;
    });
    setPendingReset(null);
  }, [pendingReset, draft, activeView, activeTab, defs]);

  const handleUndoReset = () => {
    if (!undoSnapshot) return;
    setDraft(undoSnapshot);
    setValidationErrors({});
    setUndoSnapshot(null);
  };

  const applyDraft = useCallback((): boolean => {
    if (invalidCount > 0) return false;

    const updates: SettingsUpdateEntry[] = [];
    const allGlobalIds = new Set([...Object.keys(storeGlobal), ...Object.keys(draft.global)]);
    for (const id of allGlobalIds) {
      if (!settingValuesEqual(storeGlobal[id], draft.global[id])) {
        updates.push({ id, value: draft.global[id] });
      }
    }

    const allViews = new Set([...Object.keys(storeByView), ...Object.keys(draft.byView)]);
    for (const viewKey of allViews) {
      const prevBucket = storeByView[viewKey] ?? {};
      const nextBucket = draft.byView[viewKey] ?? {};
      const ids = new Set([...Object.keys(prevBucket), ...Object.keys(nextBucket)]);
      for (const id of ids) {
        if (!settingValuesEqual(prevBucket[id], nextBucket[id])) {
          updates.push({ id, value: nextBucket[id], view: viewKey as ViewKind });
        }
      }
    }

    if (updates.length > 0) {
      setMany(updates);
    }

    // Apply session overrides to active SessionDescriptor if changed.
    if (activeSession) {
      const sessChanged = !settingValuesEqual(savedSessionSettings, draft.session);
      if (sessChanged) {
        const cleanedSession: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(draft.session)) {
          const def = defById.get(k);
          if (def && def.scope !== "global" && v !== undefined) {
            cleanedSession[k] = validateSettingValue(def, v);
          }
        }
        const nextOptions = { ...(activeSession.options ?? {}) };
        if (Object.keys(cleanedSession).length > 0) {
          nextOptions.settings = cleanedSession;
        } else {
          delete nextOptions.settings;
        }
        updateActiveSession({ options: nextOptions });
      }
    }

    return true;
  }, [
    invalidCount,
    storeGlobal,
    storeByView,
    draft,
    setMany,
    activeSession,
    savedSessionSettings,
    defById,
    updateActiveSession,
  ]);

  const handleApplyAndClose = () => {
    if (applyDraft()) {
      handleClose();
    }
  };

  const handleOpenJsonMode = () => {
    setJsonMode((prev) => {
      const next = !prev;
      if (next) {
        setJsonText(
          JSON.stringify(
            {
              global: draft.global,
              byView: draft.byView,
            },
            null,
            2
          )
        );
        setJsonEditing(false);
        setJsonError(null);
      }
      return next;
    });
  };

  const handleApplyJsonEdit = () => {
    try {
      const parsed = JSON.parse(jsonText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setJsonError("JSON root must be an object with global and/or byView keys.");
        return;
      }
      const obj = parsed as { global?: Record<string, unknown>; byView?: Record<string, Record<string, unknown>> };
      const nextGlobal: Record<string, unknown> = {};
      const nextByView: Record<string, Record<string, unknown>> = {};

      if (obj.global && typeof obj.global === "object" && !Array.isArray(obj.global)) {
        for (const [id, val] of Object.entries(obj.global)) {
          const def = defById.get(id);
          if (!def) {
            setJsonError(`Unknown setting id "${id}".`);
            return;
          }
          nextGlobal[id] = validateSettingValue(def, val);
        }
      }
      if (obj.byView && typeof obj.byView === "object" && !Array.isArray(obj.byView)) {
        for (const [viewKey, bucket] of Object.entries(obj.byView)) {
          if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue;
          nextByView[viewKey] = {};
          for (const [id, val] of Object.entries(bucket)) {
            const def = defById.get(id);
            if (!def) {
              setJsonError(`Unknown setting id "${id}" in view "${viewKey}".`);
              return;
            }
            if (def.scope === "global") {
              setJsonError(`Setting "${id}" is global-only and cannot be set under byView.${viewKey}.`);
              return;
            }
            nextByView[viewKey][id] = validateSettingValue(def, val);
          }
        }
      }

      setUndoSnapshot(cloneSettingValue(draft));
      setDraft((prev) => ({ ...prev, global: nextGlobal, byView: nextByView }));
      setValidationErrors({});
      setJsonError(null);
      setJsonEditing(false);
    } catch (err) {
      if (err instanceof SettingsValidationError) {
        setJsonError(
          `${err.settingId ? `${err.settingId}: ` : ""}${t(err.messageKey, err.message, err.params)}`
        );
      } else {
        setJsonError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleUseSessionAsViewDefault = () => {
    if (!activeView) return;
    const count = copySessionOverridesToViewDefaults(activeView, draft.session);
    syncDraftFromStores();
    setCopiedNotice(
      count > 0
        ? `Copied ${count} session override(s) to ${activeView} view defaults.`
        : "No session overrides to copy."
    );
  };

  if (!open) return null;

  const isSearching = searchQuery.trim().length > 0;
  const activeTheme = (draft.global["appearance.theme"] as string | undefined) ?? "light";
  const previewAccent =
    (draft.global["appearance.accentColor"] as string | undefined) ?? "#3b82f6";
  const surfaceHex = activeTheme === "dark" || activeTheme === "high-contrast" ? "#151a26" : "#ffffff";

  // Group rows by subsection when browsing a category.
  const groupedCategoryRows = (() => {
    const groups: Array<{ key: string; defs: SettingDefinition[] }> = [];
    const bySub = new Map<string, SettingDefinition[]>();
    for (const def of visibleCategoryDefs) {
      const key = def.subsectionKey ?? "";
      let list = bySub.get(key);
      if (!list) {
        list = [];
        bySub.set(key, list);
        groups.push({ key, defs: list });
      }
      list.push(def);
    }
    return groups;
  })();

  const renderSettingRow = (
    def: SettingDefinition,
    labelSpans: readonly MatchSpan[] = [],
    descSpans: readonly MatchSpan[] = [],
    highlighted = false
  ) => {
    const { value, isModified, source } = resolveDraftRow(def);
    const error = validationErrors[def.id] ?? null;
    const disabledByScope =
      (editScope === "view" || editScope === "session") && def.scope === "global";
    const labelId = `setting-label-${def.id}`;
    const descriptionId = `setting-desc-${def.id}`;
    const errorId = `setting-err-${def.id}`;
    const labelText = t(def.labelKey);
    const descText = t(def.descriptionKey);

    return (
      <div
        key={def.id}
        data-testid={`setting-row-${def.id}`}
        data-modified={isModified ? "true" : "false"}
        className={clsx(
          "flex flex-col justify-between gap-3 rounded-lg border px-3.5 py-3 transition-colors sm:flex-row sm:items-start",
          highlighted
            ? "border-dv-blue bg-dv-blue/5 ring-1 ring-dv-blue/30"
            : isModified
              ? "border-dv-blue/35 bg-dv-blue/[0.03]"
              : "border-dv-border bg-dv-panel/70"
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <label
              id={labelId}
              className="text-xs font-semibold text-dv-text"
            >
              <HighlightedText text={labelText} spans={labelSpans} />
            </label>
            {isModified && (
              <span
                data-testid={`setting-modified-badge-${def.id}`}
                className="rounded-full bg-dv-blue/15 px-1.5 py-0.5 text-[10px] font-medium text-dv-blue"
              >
                {source === "view"
                  ? `${t("settings.ui.modified")} (${activeView})`
                  : source === "session"
                    ? `${t("settings.ui.modified")} (session)`
                    : t("settings.ui.modified")}
              </span>
            )}
            {def.requiresRestart && (
              <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                {t("settings.ui.requiresRestart")}
              </span>
            )}
            {def.advanced && (
              <span className="rounded-full border border-dv-border px-1.5 py-0.5 text-[10px] text-dv-text-muted">
                Advanced
              </span>
            )}
          </div>
          <p id={descriptionId} className="mt-0.5 text-xs text-dv-text-muted">
            <HighlightedText text={descText} spans={descSpans} />
          </p>
          <div className="mt-1 flex items-center gap-2 font-mono text-[10px] text-dv-text-muted">
            <span>{def.id}</span>
            {disabledByScope && (
              <span className="font-sans text-amber-700 dark:text-amber-300">
                · Global setting (switch to Global scope to edit)
              </span>
            )}
          </div>
          {error && (
            <p
              id={errorId}
              role="alert"
              data-testid={`setting-error-${def.id}`}
              className="mt-1 text-xs font-medium text-dv-diff"
            >
              {error}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-start gap-2">
          <SettingControl
            def={def}
            value={value}
            onChange={(v) => handleFieldChange(def, v)}
            error={error}
            disabled={disabledByScope}
            allKeybindings={allKeybindings}
            surfaceHex={surfaceHex}
            labelId={labelId}
            descriptionId={descriptionId}
            errorId={errorId}
          />
          {isModified && !disabledByScope && (
            <button
              type="button"
              onClick={() => handleResetRow(def)}
              aria-label={`Reset ${labelText}`}
              title={`Reset ${labelText} to default`}
              data-testid={`setting-reset-${def.id}`}
              className="toolbar-btn rounded-md border border-dv-border p-1.5 text-dv-text-muted hover:text-dv-text"
            >
              <RotateCcw size={12} />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 backdrop-blur-[1px] sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        data-testid="settings-dialog"
        className="flex h-full w-full flex-col overflow-hidden bg-dv-bg text-dv-text shadow-2xl sm:h-[85vh] sm:max-h-[760px] sm:max-w-5xl sm:rounded-xl sm:border sm:border-dv-border"
      >
        {/* Header */}
        <header className="flex flex-wrap items-center gap-2 border-b border-dv-border bg-dv-panel px-4 py-3">
          <div className="flex items-center gap-2">
            <Sliders size={16} className="text-dv-blue" />
            <h2 id="settings-dialog-title" className="text-sm font-semibold">
              {t("settings.ui.title")}
            </h2>
          </div>

          <div className="relative min-w-[200px] flex-1">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-dv-text-muted"
            />
            <input
              ref={searchInputRef}
              type="search"
              data-testid="settings-search-input"
              aria-label={t("settings.ui.searchPlaceholder")}
              placeholder={t("settings.ui.searchPlaceholder")}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setActiveSearchIdx(0);
                setJsonMode(false);
              }}
              onKeyDown={(e) => {
                if (!isSearching || searchHits.length === 0) return;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveSearchIdx((idx) => (idx + 1) % searchHits.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveSearchIdx((idx) => (idx - 1 + searchHits.length) % searchHits.length);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const hit = searchHits[activeSearchIdx];
                  if (hit) {
                    const rowControl = dialogRef.current?.querySelector<HTMLElement>(
                      `[data-testid="setting-control-${hit.def.id}"]`
                    );
                    rowControl?.focus();
                  }
                }
              }}
              className="w-full rounded-md border border-dv-border bg-dv-bg py-1.5 pl-8 pr-3 text-xs text-dv-text outline-none focus:border-dv-blue"
            />
          </div>

          {/* Live preview toggle */}
          <button
            type="button"
            aria-pressed={livePreview}
            onClick={() => setLivePreview((p) => !p)}
            data-testid="settings-live-preview-toggle"
            className={clsx(
              "toolbar-btn inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium",
              livePreview
                ? "border-dv-blue/40 bg-dv-blue/10 text-dv-blue"
                : "border-dv-border text-dv-text-muted"
            )}
          >
            <Eye size={13} /> {t("settings.ui.livePreview")}
          </button>

          {/* Restore defaults dropdown */}
          <div className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={resetMenuOpen}
              data-testid="settings-restore-defaults-btn"
              onClick={() => setResetMenuOpen((o) => !o)}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-dv-border px-2.5 py-1.5 text-xs font-medium text-dv-text"
            >
              <RotateCcw size={13} /> {t("settings.ui.restoreDefaults")}
            </button>
            {resetMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full z-30 mt-1 w-56 rounded-lg border border-dv-border bg-dv-panel p-1 shadow-xl"
              >
                {activeTab !== "import-export" && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="settings-reset-category-item"
                    onClick={() => {
                      setResetMenuOpen(false);
                      setPendingReset({
                        kind: "category",
                        summary: `Reset all settings in "${t(`settings.category.${activeTab}.label`)}" back to their defaults?`,
                      });
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-dv-text hover:bg-dv-bg"
                  >
                    {t("settings.ui.resetCategory")}
                  </button>
                )}
                {activeView && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="settings-reset-view-item"
                    onClick={() => {
                      setResetMenuOpen(false);
                      setPendingReset({
                        kind: "view",
                        summary: `Clear all per-view overrides for "${activeView}"?`,
                      });
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-dv-text hover:bg-dv-bg"
                  >
                    {t("settings.ui.resetView", "Reset {view} defaults", { view: activeView })}
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  data-testid="settings-clear-recent-paths-item"
                  onClick={() => {
                    setResetMenuOpen(false);
                    useLauncherStore.getState().clearRecentPaths();
                    setCopiedNotice("Cleared recent comparison paths.");
                    setTimeout(() => setCopiedNotice(null), 2000);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-dv-text hover:bg-dv-bg"
                >
                  Clear recent paths
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="settings-reset-layouts-item"
                  onClick={() => {
                    setResetMenuOpen(false);
                    setPendingReset({
                      kind: "layouts",
                      summary:
                        "Reset all workspace pane sizes, panel visibility, and layout presets across every view and session?",
                    });
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-dv-text hover:bg-dv-bg"
                >
                  Reset all layouts
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="settings-reset-all-item"
                  onClick={() => {
                    setResetMenuOpen(false);
                    setPendingReset({
                      kind: "all",
                      summary:
                        "Reset every global, per-view, and session preference to built-in defaults? A backup will be saved.",
                    });
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-dv-diff hover:bg-dv-diff/10"
                >
                  {t("settings.ui.resetAll")}
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close Settings"
            data-testid="settings-close-btn"
            className="toolbar-btn rounded-md p-1.5 text-dv-text-muted hover:text-dv-text"
          >
            <X size={16} />
          </button>
        </header>

        {/* Live search results count announcer for screen readers */}
        <div className="sr-only" aria-live="polite" data-testid="settings-search-live">
          {isSearching
            ? t("settings.ui.searchResultsCount", "{count} matching settings", {
                count: searchHits.length,
              })
            : ""}
        </div>

        {/* Corrupt / migration warning banner */}
        {warnings.length > 0 && (
          <div
            role="alert"
            data-testid="settings-warnings-banner"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle size={14} className="shrink-0" />
              <span>
                {t(warnings[0].messageKey, warnings[0].detail ?? "Settings warning", {
                  settingId: warnings[0].settingId ?? "",
                })}
                {warnings.length > 1 ? ` (+${warnings.length - 1} more)` : ""}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {hasBackup && (
                <button
                  type="button"
                  onClick={() => {
                    if (restoreBackup()) syncDraftFromStores();
                  }}
                  className="rounded border border-amber-500/50 px-2 py-0.5 text-xs font-medium hover:bg-amber-200/50"
                >
                  Restore backup
                </button>
              )}
              <button
                type="button"
                onClick={dismissWarnings}
                className="rounded px-2 py-0.5 text-xs underline"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Destructive reset confirmation strip */}
        {pendingReset && (
          <div
            role="alertdialog"
            aria-label="Confirm settings reset"
            data-testid="settings-reset-confirm"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-dv-diff/30 bg-dv-diff/10 px-4 py-2 text-xs text-dv-text"
          >
            <span>{pendingReset.summary}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPendingReset(null)}
                className="toolbar-btn rounded border border-dv-border bg-dv-panel px-2.5 py-1 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="settings-reset-confirm-btn"
                onClick={executePendingReset}
                className="rounded bg-dv-diff px-2.5 py-1 text-xs font-medium text-white"
              >
                Confirm reset
              </button>
            </div>
          </div>
        )}

        {/* Body: left sidebar + right content */}
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Left Navigation */}
          <nav
            aria-label="Settings categories"
            className="flex shrink-0 flex-col border-b border-dv-border bg-dv-panel/50 sm:w-60 sm:border-b-0 sm:border-r"
          >
            <div className="flex gap-1 overflow-x-auto p-2 sm:flex-1 sm:flex-col sm:overflow-y-auto">
              {SETTINGS_CATEGORIES.map((cat) => {
                const Icon = CATEGORY_ICONS[cat.icon] ?? Sliders;
                const active = !isSearching && !jsonMode && activeTab === cat.id;
                const modCount = modifiedCountByCategory[cat.id] ?? 0;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    data-testid={`settings-cat-${cat.id}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      setActiveTab(cat.id);
                      setDialogSection(cat.id);
                      setSearchQuery("");
                      setJsonMode(false);
                    }}
                    className={clsx(
                      "flex shrink-0 items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors",
                      active
                        ? "bg-dv-blue/12 text-dv-blue"
                        : "text-dv-text-muted hover:bg-dv-bg hover:text-dv-text"
                    )}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <Icon size={14} className="shrink-0" />
                      <span className="truncate">{t(cat.labelKey)}</span>
                    </span>
                    {modCount > 0 && (
                      <span
                        data-testid={`settings-cat-count-${cat.id}`}
                        className="rounded-full bg-dv-blue/15 px-1.5 py-0.5 text-[10px] font-semibold text-dv-blue"
                      >
                        {modCount}
                      </span>
                    )}
                  </button>
                );
              })}

              <div className="my-1 hidden h-px bg-dv-border sm:block" />

              <button
                type="button"
                data-testid="settings-cat-import-export"
                aria-current={!isSearching && !jsonMode && activeTab === "import-export" ? "page" : undefined}
                onClick={() => {
                  setActiveTab("import-export");
                  setSearchQuery("");
                  setJsonMode(false);
                }}
                className={clsx(
                  "flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors",
                  !isSearching && !jsonMode && activeTab === "import-export"
                    ? "bg-dv-blue/12 text-dv-blue"
                    : "text-dv-text-muted hover:bg-dv-bg hover:text-dv-text"
                )}
              >
                <Download size={14} className="shrink-0" />
                <span className="truncate">{t("settings.ui.importExport")}</span>
              </button>
            </div>

            {/* Sidebar footer controls */}
            <div className="flex items-center justify-between gap-2 border-t border-dv-border px-3 py-2 text-xs">
              <label className="flex cursor-pointer items-center gap-1.5 text-dv-text-muted">
                <input
                  type="checkbox"
                  data-testid="settings-advanced-toggle"
                  checked={showAdvanced}
                  onChange={(e) => setShowAdvanced(e.target.checked)}
                />
                <span>{t("settings.ui.showAdvanced")}</span>
              </label>
              <button
                type="button"
                data-testid="settings-json-mode-btn"
                onClick={handleOpenJsonMode}
                title={t("settings.ui.editJson")}
                className={clsx(
                  "toolbar-btn inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px]",
                  jsonMode ? "bg-dv-blue/15 text-dv-blue" : "text-dv-text-muted hover:text-dv-text"
                )}
              >
                <Code2 size={12} /> JSON
              </button>
            </div>
          </nav>

          {/* Main content pane */}
          <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
            {/* Scope bar when viewing/editing settings */}
            {!jsonMode && activeTab !== "import-export" && activeView && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dv-border bg-dv-panel/70 px-3 py-2">
                <div className="segmented" role="radiogroup" aria-label="Setting scope">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={editScope === "global"}
                    data-testid="settings-scope-global"
                    onClick={() => setEditScope("global")}
                    className={clsx(
                      "rounded-lg px-2.5 py-1 text-xs font-medium",
                      editScope === "global"
                        ? "bg-dv-panel text-dv-text shadow-sm ring-1 ring-dv-border"
                        : "text-dv-text-muted hover:text-dv-text"
                    )}
                  >
                    {t("settings.ui.scopeGlobal")}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={editScope === "view"}
                    data-testid="settings-scope-view"
                    onClick={() => setEditScope("view")}
                    className={clsx(
                      "rounded-lg px-2.5 py-1 text-xs font-medium",
                      editScope === "view"
                        ? "bg-dv-panel text-dv-text shadow-sm ring-1 ring-dv-border"
                        : "text-dv-text-muted hover:text-dv-text"
                    )}
                  >
                    {t("settings.ui.scopeView", "View defaults ({view})", { view: activeView })}
                  </button>
                  {activeSession && (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={editScope === "session"}
                      data-testid="settings-scope-session"
                      onClick={() => setEditScope("session")}
                      className={clsx(
                        "rounded-lg px-2.5 py-1 text-xs font-medium",
                        editScope === "session"
                          ? "bg-dv-panel text-dv-text shadow-sm ring-1 ring-dv-border"
                          : "text-dv-text-muted hover:text-dv-text"
                      )}
                    >
                      {t("settings.ui.scopeSession", "This session ({view})", {
                        view: activeView,
                      })}
                    </button>
                  )}
                </div>

                {editScope === "session" && activeSession && (
                  <button
                    type="button"
                    data-testid="settings-copy-session-to-view-btn"
                    onClick={handleUseSessionAsViewDefault}
                    className="toolbar-btn rounded-md border border-dv-border px-2.5 py-1 text-xs font-medium text-dv-blue"
                  >
                    {t("settings.ui.useAsViewDefault", "Use as default for new {view} sessions", {
                      view: activeView,
                    })}
                  </button>
                )}
              </div>
            )}

            {copiedNotice && (
              <p role="status" className="mb-3 rounded-md border border-dv-blue/30 bg-dv-blue/10 px-3 py-1.5 text-xs text-dv-text">
                {copiedNotice}
              </p>
            )}

            {/* Advanced JSON View / Editor */}
            {jsonMode ? (
              <div className="space-y-3" data-testid="settings-json-panel">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold">Settings JSON</h3>
                    <p className="text-xs text-dv-text-muted">
                      Inspect raw overrides or edit directly. Changes are validated against the schema before applying.
                    </p>
                  </div>
                  {!jsonEditing ? (
                    <button
                      type="button"
                      data-testid="settings-edit-json-btn"
                      onClick={() => setJsonEditing(true)}
                      className="toolbar-btn rounded-md border border-dv-border px-3 py-1.5 text-xs font-medium text-dv-text"
                    >
                      {t("settings.ui.editJson")}
                    </button>
                  ) : (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setJsonEditing(false);
                          setJsonError(null);
                        }}
                        className="toolbar-btn rounded-md border border-dv-border px-2.5 py-1 text-xs"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        data-testid="settings-apply-json-btn"
                        onClick={handleApplyJsonEdit}
                        className="btn-primary rounded-md px-3 py-1 text-xs font-medium text-white"
                      >
                        Validate & Load
                      </button>
                    </div>
                  )}
                </div>

                {jsonError && (
                  <p role="alert" data-testid="settings-json-error" className="text-xs font-medium text-dv-diff">
                    {jsonError}
                  </p>
                )}

                <textarea
                  aria-label="Settings JSON editor"
                  data-testid="settings-json-textarea"
                  readOnly={!jsonEditing}
                  value={jsonText}
                  onChange={(e) => setJsonText(e.target.value)}
                  rows={18}
                  className={clsx(
                    "w-full rounded-lg border border-dv-border bg-dv-panel p-3 font-mono text-xs text-dv-text outline-none",
                    jsonEditing ? "focus:border-dv-blue" : "opacity-85"
                  )}
                />
              </div>
            ) : isSearching ? (
              /* Search results */
              <div className="space-y-3" data-testid="settings-search-results">
                <div className="flex items-center justify-between text-xs text-dv-text-muted">
                  <span>
                    {t("settings.ui.searchResultsCount", "{count} matching settings", {
                      count: searchHits.length,
                    })}
                  </span>
                  {hiddenAdvancedSearchCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAdvanced(true)}
                      className="text-dv-blue hover:underline"
                    >
                      Show {hiddenAdvancedSearchCount} hidden advanced match(es)
                    </button>
                  )}
                </div>
                {searchHits.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-dv-border p-8 text-center text-xs text-dv-text-muted">
                    {t("settings.ui.searchNoResults", 'No settings match "{query}".', {
                      query: searchQuery,
                    })}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {searchHits.map((hit, idx) =>
                      renderSettingRow(
                        hit.def,
                        hit.labelSpans,
                        hit.descriptionSpans,
                        idx === activeSearchIdx
                      )
                    )}
                  </div>
                )}
              </div>
            ) : activeTab === "import-export" ? (
              <ImportExportPanel onImported={syncDraftFromStores} />
            ) : (
              /* Category view */
              <div className="space-y-5">
                <div>
                  <h3 className="text-base font-semibold">
                    {t(`settings.category.${activeTab}.label`)}
                  </h3>
                  <p className="mt-0.5 text-xs text-dv-text-muted">
                    {t(`settings.category.${activeTab}.description`)}
                  </p>
                </div>

                {/* Live appearance preview swatch */}
                {activeTab === "appearance" && (
                  <div
                    data-testid="settings-appearance-preview"
                    className="rounded-lg border border-dv-border bg-dv-panel p-3"
                  >
                    <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-dv-text-muted">
                      <Sparkles size={12} /> Appearance Preview
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <span
                        className="rounded-md px-2.5 py-1 font-medium"
                        style={{
                          backgroundColor: previewAccent,
                          // Pick whichever of white / near-black reads better on the chosen accent.
                          color:
                            (contrastRatio("#ffffff", previewAccent) ?? 0) >=
                            (contrastRatio("#111827", previewAccent) ?? 0)
                              ? "#ffffff"
                              : "#111827",
                        }}
                      >
                        Primary Action
                      </span>
                      <span
                        className="rounded-md border px-2.5 py-1 font-mono"
                        style={{
                          borderColor:
                            (draft.global["appearance.diffHighlightColor"] as string | undefined) ??
                            "#ef4444",
                          fontSize:
                            typeof draft.global["appearance.fontSize"] === "number"
                              ? draft.global["appearance.fontSize"]
                              : 14,
                        }}
                      >
                        - old line / + new line
                      </span>
                    </div>
                  </div>
                )}

                {groupedCategoryRows.map((group) => (
                  <section key={group.key || "default"} className="space-y-2">
                    {group.key && (
                      <h4 className="text-[11px] font-semibold uppercase tracking-wider text-dv-text-muted">
                        {t(group.key)}
                      </h4>
                    )}
                    <div className="space-y-2">
                      {group.defs.map((def) => renderSettingRow(def))}
                    </div>
                  </section>
                ))}

                {activeTab === "commands" && <KeybindingsPanel />}

                {hiddenAdvancedCategoryCount > 0 && (
                  <div
                    data-testid="settings-advanced-hidden-banner"
                    className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-dv-border bg-dv-panel/40 px-3.5 py-2.5 text-xs text-dv-text-muted"
                  >
                    <span>
                      {t(
                        "settings.ui.advancedHiddenHint",
                        '{count} advanced setting(s) hidden in this category. Enable "Show Advanced" to view them.',
                        { count: hiddenAdvancedCategoryCount }
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowAdvanced(true)}
                      className="shrink-0 font-medium text-dv-blue hover:underline"
                    >
                      {t("settings.ui.showAdvanced")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </main>
        </div>

        {/* Restart required banner */}
        {pendingRestartIds.length > 0 && (
          <div
            role="status"
            data-testid="settings-restart-banner"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
          >
            <span>{t("settings.ui.restartPrompt")}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={dismissRestartPrompt}
                className="rounded border border-amber-500/40 px-2.5 py-1 text-xs"
              >
                {t("settings.ui.restartLater")}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded bg-amber-700 px-2.5 py-1 text-xs font-medium text-white"
              >
                {t("settings.ui.restartNow")}
              </button>
            </div>
          </div>
        )}

        {/* Footer */}
        <footer className="sticky bottom-0 z-10 flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-dv-border bg-dv-panel px-4 py-3">
          <div className="flex items-center gap-3 text-xs">
            <span data-testid="settings-dirty-count" className="text-dv-text-muted">
              {dirtyCount > 0
                ? t("settings.ui.changesCount", "{count} setting(s) changed", {
                    count: dirtyCount,
                  })
                : t("settings.ui.noChanges")}
            </span>
            {invalidCount > 0 && (
              <span className="font-medium text-dv-diff">
                {invalidCount} invalid value(s)
              </span>
            )}
            {undoSnapshot && (
              <button
                type="button"
                data-testid="settings-undo-reset-btn"
                onClick={handleUndoReset}
                className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-dv-border px-2 py-1 text-xs font-medium text-dv-blue"
              >
                <Undo2 size={12} /> {t("settings.ui.undoReset")}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="settings-cancel-btn"
              onClick={handleClose}
              className="toolbar-btn rounded-md border border-dv-border px-3 py-1.5 text-xs font-medium text-dv-text"
            >
              {t("settings.ui.cancel")}
            </button>
            <button
              type="button"
              data-testid="settings-apply-btn"
              disabled={dirtyCount === 0 || invalidCount > 0}
              onClick={() => void applyDraft()}
              className="toolbar-btn rounded-md border border-dv-blue/40 bg-dv-blue/10 px-3 py-1.5 text-xs font-medium text-dv-blue disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("settings.ui.apply")}
            </button>
            <button
              type="button"
              data-testid="settings-ok-btn"
              disabled={invalidCount > 0}
              onClick={handleApplyAndClose}
              className="btn-primary rounded-md px-4 py-1.5 text-xs font-semibold text-white"
            >
              {t("settings.ui.ok")}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
