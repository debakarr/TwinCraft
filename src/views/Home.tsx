import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { CommandMenuBar, useCommandHandlers } from "@/components/commands";
import { executeAppCommand } from "@/stores/commandStore";
import { useAppStore } from "@/stores/appStore";
import {
  getResponsiveMode,
  SIDE_PANEL_DEFAULT,
  SIDE_PANEL_MAX,
  SIDE_PANEL_MIN,
} from "@/lib/layout";
import { useLayoutStore, useViewLayout } from "@/stores/layoutStore";
import { Splitter, useElementSize } from "@/components/layout";
import {
  createSession,
  getView,
  listViews,
  makeSessionInput,
  ViewResolutionError,
  type InputSlot,
  type SessionInput,
  type ViewKind,
} from "@/lib/views";
import {
  deriveSessionName,
  searchSessions,
  sessionInputsAlive,
  type SessionRecord,
} from "@/lib/sessions";
import { displayName } from "@/lib/fileStore";
import {
  readSystemClipboardText,
  setClipboardText,
} from "@/lib/search";
import { ClipboardCompareModal } from "@/components/search";
import { ViewIcon, viewTileBg } from "@/components/ViewIcon";
import { PathPicker } from "@/components/PathPicker";
import { TabBar } from "@/components/TabBar";
import { ThemeToggle } from "@/components/ThemeToggle";
import { VirtualSessionList } from "@/components/VirtualSessionList";
import { isMac } from "@/lib/platform";
import {
  Star,
  Clock,
  ArrowRight,
  Search,
  Command,
  FolderKanban,
  Layers,
  Lock,
  ClipboardPaste,
  Settings,
} from "lucide-react";
import { useSettingsStore } from "@/stores/settingsStore";
import { clsx } from "clsx";

export function Home() {
  const sessions = useAppStore((s) => s.sessions);
  const tabs = useAppStore((s) => s.tabs);
  const openTab = useAppStore((s) => s.openTab);
  const openSavedSession = useAppStore((s) => s.openSavedSession);
  const createSessionRecord = useAppStore((s) => s.createSessionRecord);
  const removeSession = useAppStore((s) => s.removeSession);
  const setActiveModal = useAppStore((s) => s.setActiveModal);

  const homeViews = listViews({ showOnHome: true });
  const defaultKind: ViewKind = homeViews[0]?.kind ?? "folder";

  const [selectedView, setSelectedView] = useState<ViewKind>(defaultKind);
  const [slotValues, setSlotValues] = useState<Partial<Record<InputSlot, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [sessionQuery, setSessionQuery] = useState("");
  const [clipboardFallbackMsg, setClipboardFallbackMsg] = useState<string | null>(null);
  const homeRootRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const homeSize = useElementSize(homeRootRef);
  const responsiveMode = getResponsiveMode(homeSize.width);
  const isCompact = responsiveMode === "compact";
  const homeLayout = useViewLayout("home", undefined, homeSize);
  const setRegionState = useLayoutStore((s) => s.setRegionState);
  const sidebarWidth = homeLayout.regions.rightPanel.size;

  const openClipboardComparison = useCallback(
    (clipText: string) => {
      const clipKey = setClipboardText(clipText);
      const rightRaw = slotValues.right?.trim() || slotValues.left?.trim() || "";
      const rightName = rightRaw ? displayName(rightRaw) : "";
      const inputs: Partial<Record<InputSlot, SessionInput>> = {
        left: { slot: "left", path: clipKey, displayName: "Clipboard", kind: "file" },
        ...(rightRaw
          ? { right: { slot: "right", path: rightRaw, displayName: rightName, kind: "file" } }
          : {}),
      };
      const title = rightName ? `Clipboard ↔ ${rightName}` : "Clipboard";
      const descriptor = createSession(inputs, { view: "text", title });
      openTab(descriptor, { title });
    },
    [slotValues.left, slotValues.right, openTab]
  );

  const handleCompareWithClipboard = useCallback(async () => {
    setError(null);
    const res = await readSystemClipboardText();
    if (res.ok) {
      openClipboardComparison(res.text);
    } else {
      setClipboardFallbackMsg(res.message);
    }
  }, [openClipboardComparison]);

  useCommandHandlers(
    {
      "file.compareClipboard": {
        run: () => handleCompareWithClipboard(),
      },
    },
    { view: "home" }
  );

  const selectedDef = useMemo(
    () => homeViews.find((v) => v.kind === selectedView) ?? homeViews[0],
    [homeViews, selectedView]
  );

  const setSlot = (slot: InputSlot, value: string) => {
    setError(null);
    setSlotValues((prev) => ({ ...prev, [slot]: value }));
  };

  const hasAnyInput = selectedDef
    ? selectedDef.inputs.some((spec) => Boolean(slotValues[spec.slot]?.trim()))
    : false;

  const handleOpen = () => {
    if (!selectedDef || !hasAnyInput) return;
    setError(null);

    const inputs: Partial<Record<InputSlot, SessionInput>> = {};
    for (const spec of selectedDef.inputs) {
      const raw = slotValues[spec.slot]?.trim();
      if (!raw) continue;
      const kind = spec.kind === "either" ? undefined : spec.kind;
      inputs[spec.slot] = makeSessionInput(spec.slot, raw, undefined, kind);
    }

    try {
      const descriptor = createSession(inputs, { view: selectedDef.kind });
      const name = deriveSessionName(descriptor);
      const record = createSessionRecord(descriptor, { name });
      openTab(descriptor, { sessionId: record.id, title: record.name });
    } catch (e) {
      if (e instanceof ViewResolutionError) {
        setError(e.message);
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const handleOpenSaved = (s: SessionRecord) => {
    openSavedSession(s.id);
  };

  const filteredSessions = useMemo(
    () => searchSessions(sessions, sessionQuery),
    [sessions, sessionQuery]
  );
  const recentSessions = useMemo(() => sessions.slice(0, 6), [sessions]);

  return (
    <div
      ref={homeRootRef}
      data-testid="home-view"
      data-responsive-mode={responsiveMode}
      className="flex flex-col h-full bg-bc-bg text-bc-text overflow-x-hidden"
    >
      {/* Top bar — drag region on macOS, inset for traffic lights.
          No backdrop-filter: it breaks -webkit-app-region: drag in Electron. */}
      <div
        className={clsx(
          "app-drag flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-bc-border bg-bc-panel select-none",
          isMac() && "pl-[76px]",
          isCompact && "px-2"
        )}
      >
        <div className="flex items-center gap-2.5">
          <CommandMenuBar />
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-bc-blue to-bc-accent shadow-md shadow-bc-blue/30">
            <img src="./diverge.svg" alt="logo" className="w-6 h-6 rounded-md" />
          </div>
          <span className="text-[15px] font-semibold tracking-tight">Diverge</span>
          <span className="rounded-full border border-bc-border bg-bc-panel px-2 py-0.5 text-[10px] font-medium text-bc-text-muted">
            v{__APP_VERSION__}
          </span>
        </div>
        <div className="app-no-drag flex items-center gap-1.5">
          {tabs.length === 0 && (
            <>
              <button
                type="button"
                onClick={() => setActiveModal("sessions")}
                title="Open Session Manager"
                className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs text-bc-text-muted hover:text-bc-text"
              >
                <FolderKanban size={14} /> Sessions
              </button>
              <button
                type="button"
                onClick={() => setActiveModal("workspaces")}
                title="Manage Workspaces"
                className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs text-bc-text-muted hover:text-bc-text"
              >
                <Layers size={14} /> Workspaces
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void executeAppCommand("palette.open")}
            data-testid="home-palette-btn"
            aria-label="Open Command Palette"
            title={isMac() ? "Command Palette (⌘⇧P)" : "Command Palette (Ctrl+Shift+P)"}
            className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
          >
            <Command size={18} />
          </button>
          <button
            type="button"
            onClick={() => useSettingsStore.getState().openSettings({ view: null, scope: "global" })}
            data-testid="home-settings-btn"
            aria-label="Open Settings"
            title="Settings (Cmd/Ctrl+,)"
            className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
          >
            <Settings size={18} />
          </button>
          <ThemeToggle size={18} />
        </div>
      </div>

      {/* Tab strip below title bar when tabs are open */}
      {tabs.length > 0 && <TabBar />}

      <div
        className={clsx(
          "flex flex-1 min-h-0",
          isCompact ? "flex-col overflow-y-auto overflow-x-hidden" : "flex-row overflow-hidden"
        )}
      >
        {/* Left: hero + registered view tiles + dynamic input pickers */}
        <div
          className={clsx(
            "min-w-0",
            isCompact ? "shrink-0 p-3" : "flex-1 overflow-auto p-8"
          )}
        >
          <div className="max-w-2xl animate-slide-in">
            <h1 className="text-2xl font-bold tracking-tight">
              New <span className="gradient-text">Comparison</span>
            </h1>
            <p className="mt-1 text-sm text-bc-text-muted">
              Pick what you want to compare — folders, files, or a three-way merge.
            </p>
          </div>

          <div
            className={clsx(
              "mt-6 grid max-w-2xl gap-3",
              isCompact ? "grid-cols-1" : "grid-cols-3"
            )}
          >
            {homeViews.map((v) => {
              const isActive = selectedDef?.kind === v.kind;
              return (
                <button
                  key={v.kind}
                  onClick={() => {
                    setSelectedView(v.kind);
                    setError(null);
                  }}
                  className={clsx(
                    "card-lift flex flex-col items-start gap-3 rounded-xl border p-4 text-left",
                    isActive
                      ? "border-bc-blue/50 bg-bc-blue/5 ring-2 ring-bc-blue/20"
                      : "border-bc-border bg-bc-panel/60 hover:border-bc-blue/40"
                  )}
                >
                  <div
                    className={clsx(
                      "flex h-10 w-10 items-center justify-center rounded-lg transition-transform group-hover:scale-105",
                      viewTileBg(v.color)
                    )}
                  >
                    <ViewIcon name={v.icon} size={20} />
                  </div>
                  <div>
                    <div className="text-sm font-semibold">{v.label}</div>
                    <div className="mt-0.5 text-xs leading-snug text-bc-text-muted">{v.description}</div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Path inputs driven by view definition */}
          {selectedDef && (
            <div className="mt-5 max-w-2xl rounded-xl border border-bc-border bg-bc-panel/60 p-5 shadow-sm">
              <div className="mb-4 flex items-center gap-2">
                <div
                  className={clsx(
                    "flex h-7 w-7 items-center justify-center rounded-md",
                    viewTileBg(selectedDef.color)
                  )}
                >
                  <ViewIcon name={selectedDef.icon} size={15} />
                </div>
                <h3 className="text-sm font-semibold">{selectedDef.label}</h3>
              </div>
              <div className="space-y-2.5">
                {selectedDef.inputs.map((spec) => (
                  <PathPicker
                    key={spec.slot}
                    label={spec.label}
                    value={slotValues[spec.slot] ?? ""}
                    onChange={(v) => setSlot(spec.slot, v)}
                    type={spec.kind === "folder" ? "folder" : "file"}
                  />
                ))}
              </div>
              {error && (
                <p role="alert" className="mt-3 text-xs text-bc-diff">
                  {error}
                </p>
              )}
              <div className={clsx("mt-4 flex gap-2", isCompact && "flex-col")}>
                <button
                  onClick={handleOpen}
                  disabled={!hasAnyInput}
                  className="btn-primary flex flex-1 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold text-white"
                >
                  Compare <ArrowRight size={16} />
                </button>
                {selectedDef.kind === "text" && (
                  <button
                    type="button"
                    data-testid="home-compare-clipboard-btn"
                    onClick={() => void handleCompareWithClipboard()}
                    title="Compare clipboard text with the selected file"
                    className="toolbar-btn flex items-center justify-center gap-1.5 rounded-lg border border-bc-border px-3 py-2 text-sm font-medium text-bc-text hover:border-bc-blue"
                  >
                    <ClipboardPaste size={15} /> Compare with Clipboard
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {!isCompact && (
          <Splitter
            orientation="vertical"
            value={sidebarWidth}
            unit="px"
            min={SIDE_PANEL_MIN}
            max={SIDE_PANEL_MAX}
            defaultValue={SIDE_PANEL_DEFAULT}
            inverted
            controlsId="home-sessions-sidebar"
            label="Resize saved sessions sidebar"
            testId="home-sidebar-splitter"
            onChange={(next) => {
              if (sidebarRef.current) {
                sidebarRef.current.style.width = `${Math.round(next)}px`;
              }
            }}
            onCommit={(finalWidth) => {
              setRegionState("home", "rightPanel", { size: finalWidth });
            }}
          />
        )}

        {/* Right: Saved & recent sessions (virtualized for 500+ sessions) */}
        <div
          id="home-sessions-sidebar"
          ref={sidebarRef}
          data-testid="home-sessions-sidebar"
          style={isCompact ? undefined : { width: sidebarWidth }}
          className={clsx(
            "shrink-0 flex flex-col gap-4 bg-bc-panel/40 p-4 backdrop-blur-sm",
            isCompact
              ? "w-full border-t border-bc-border"
              : "overflow-hidden border-l border-bc-border"
          )}
        >
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-bc-text-muted">
                <Star size={12} /> Saved Sessions ({sessions.length})
              </h3>
              <button
                type="button"
                onClick={() => setActiveModal("sessions")}
                className="text-[11px] font-medium text-bc-blue hover:underline"
              >
                Manage
              </button>
            </div>

            {sessions.length > 0 && (
              <div className="relative mb-2">
                <Search
                  size={12}
                  className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-bc-text-muted"
                />
                <input
                  type="search"
                  value={sessionQuery}
                  onChange={(e) => setSessionQuery(e.target.value)}
                  placeholder="Filter name, path, format, tag…"
                  aria-label="Filter saved sessions"
                  className="w-full rounded-md border border-bc-border bg-bc-bg py-1 pl-7 pr-2 text-xs outline-none focus:border-bc-blue"
                />
              </div>
            )}

            <div className="min-h-0 flex-1">
              <VirtualSessionList
                sessions={filteredSessions}
                onOpen={handleOpenSaved}
                onRemove={removeSession}
                height={340}
              />
            </div>
          </div>

          <div className="shrink-0">
            <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-bc-text-muted">
              <Clock size={12} /> Recent
            </h3>
            {recentSessions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-bc-border px-3 py-4 text-center text-xs italic text-bc-text-muted">
                No recent comparisons
              </p>
            ) : (
              <div className="space-y-1">
                {recentSessions.map((s) => {
                  const def = getView(s.descriptor.view, { includeDisabled: true });
                  const alive = sessionInputsAlive(s.descriptor);
                  return (
                    <div
                      key={s.id}
                      className={clsx(
                        "flex cursor-pointer items-center gap-2 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:border-bc-border hover:bg-bc-panel",
                        !alive && "opacity-60"
                      )}
                      onClick={() => handleOpenSaved(s)}
                      title={alive ? undefined : "Files from a previous session — you'll be asked to pick them again"}
                    >
                      <div className={clsx("flex h-5 w-5 shrink-0 items-center justify-center rounded", viewTileBg(def?.color))}>
                        <ViewIcon name={def?.icon ?? "FileText"} size={11} />
                      </div>
                      <span className="flex-1 truncate text-xs">{s.name}</span>
                      {s.locked && <Lock size={10} className="shrink-0 text-amber-600 dark:text-amber-400" />}
                      <span className="text-[10px] text-bc-text-muted">
                        {new Date(s.updatedAt).toLocaleDateString()}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
      {clipboardFallbackMsg && (
        <ClipboardCompareModal
          message={clipboardFallbackMsg}
          targetDescription={
            slotValues.right?.trim()
              ? displayName(slotValues.right.trim())
              : slotValues.left?.trim()
                ? displayName(slotValues.left.trim())
                : undefined
          }
          onConfirm={(pasted) => {
            setClipboardFallbackMsg(null);
            openClipboardComparison(pasted);
          }}
          onClose={() => setClipboardFallbackMsg(null)}
        />
      )}
    </div>
  );
}
