import { useState, useMemo, useCallback, useRef } from "react";
import { CommandMenuBar, useCommandHandlers } from "@/components/commands";
import { ActivityBadge } from "@/components/feedback";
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
  type InputSlot,
  type SessionInput,
  type ViewKind,
} from "@/lib/views";
import {
  modeToDefaultView,
  viewToCompareMode,
  type CompareSlot,
} from "@/lib/compare";
import {
  searchSessions,
  sessionInputsAlive,
  type SessionRecord,
} from "@/lib/sessions";
import { displayName } from "@/lib/fileStore";
import {
  readSystemClipboardText,
  setClipboardText,
} from "@/lib/search";
import { CompareDialog } from "@/components/compare";
import { WelcomePanel, WhatsNewBanner } from "@/components/onboarding";
import { createSample, type SampleKind } from "@/lib/samples";
import { ClipboardCompareModal } from "@/components/search";
import { CaptureSnapshotModal } from "@/components/snapshot/CaptureSnapshotModal";
import { CompareSnapshotModal } from "@/components/snapshot/CompareSnapshotModal";
import { DEFAULT_FOLDER_CRITERIA, mergeFolderCriteria } from "@/lib/folder";
import { ViewIcon, viewTileBg } from "@/components/ViewIcon";
import { TabBar } from "@/components/TabBar";
import { ThemeToggle } from "@/components/ThemeToggle";
import { VirtualSessionList } from "@/components/VirtualSessionList";
import { isMac } from "@/lib/platform";
import {
  Star,
  Clock,
  FilePlus2,
  Pin,
  Play,
  Search,
  Command,
  FolderKanban,
  Layers,
  Lock,
  ClipboardPaste,
  Settings,
  Camera,
  FolderGit2,
  ShieldCheck,
  RefreshCw,
  FileCode2,
} from "lucide-react";
import { useAutomationStore } from "@/stores/automationStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { BidiText, formatDate, FormattedMessage, useT } from "@/lib/i18n";
import { clsx } from "clsx";

export function Home() {
  const tr = useT();
  const sessions = useAppStore((s) => s.sessions);
  const tabs = useAppStore((s) => s.tabs);
  const openTab = useAppStore((s) => s.openTab);
  const openSavedSession = useAppStore((s) => s.openSavedSession);
  const removeSession = useAppStore((s) => s.removeSession);
  const setActiveModal = useAppStore((s) => s.setActiveModal);

  const homeViews = listViews({ showOnHome: true });
  const defaultKind: ViewKind = homeViews[0]?.kind ?? "folder";

  const [selectedView, setSelectedView] = useState<ViewKind>(defaultKind);
  const [slotValues, setSlotValues] = useState<Partial<Record<CompareSlot, string>>>({});
  const [sessionQuery, setSessionQuery] = useState("");
  const [clipboardFallbackMsg, setClipboardFallbackMsg] = useState<string | null>(null);
  const [showCaptureSnapshot, setShowCaptureSnapshot] = useState(false);
  const [showCompareSnapshot, setShowCompareSnapshot] = useState(false);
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
    const res = await readSystemClipboardText();
    if (res.ok) {
      openClipboardComparison(res.text);
    } else {
      setClipboardFallbackMsg(res.message);
    }
  }, [openClipboardComparison]);

  const handleTrySample = useCallback(
    (kind: SampleKind) => {
      const sample = createSample(kind);
      // Opened without a session record, so samples never appear in saved or recent lists.
      openTab(sample.descriptor, { title: sample.descriptor.title });
    },
    [openTab]
  );

  const handleOpenFolderSync = useCallback(() => {
    const leftRaw = slotValues.left?.trim();
    const rightRaw = slotValues.right?.trim();
    const inputs: Partial<Record<InputSlot, SessionInput>> = {};
    if (leftRaw) {
      inputs.left = makeSessionInput("left", leftRaw, displayName(leftRaw), "folder");
    }
    if (rightRaw) {
      inputs.right = makeSessionInput("right", rightRaw, displayName(rightRaw), "folder");
    }
    const descriptor = createSession(inputs, { view: "sync", title: tr("sync.view.title") });
    openTab(descriptor);
  }, [openTab, slotValues.left, slotValues.right, tr]);

  const handleOpenFolderMerge = useCallback(() => {
    const leftRaw = slotValues.left?.trim();
    const rightRaw = slotValues.right?.trim();
    const baseRaw = slotValues.base?.trim();
    const inputs: Partial<Record<InputSlot, SessionInput>> = {};
    if (leftRaw) {
      inputs.left = makeSessionInput("left", leftRaw, displayName(leftRaw), "folder");
    }
    if (baseRaw) {
      inputs.base = makeSessionInput("base", baseRaw, displayName(baseRaw), "folder");
    }
    if (rightRaw) {
      inputs.right = makeSessionInput("right", rightRaw, displayName(rightRaw), "folder");
    }
    const descriptor = createSession(inputs, {
      view: "folder-merge",
      title: tr("folderMerge.view.title"),
    });
    openTab(descriptor);
  }, [openTab, slotValues.base, slotValues.left, slotValues.right, tr]);

  useCommandHandlers(
    {
      "file.compareClipboard": {
        run: () => handleCompareWithClipboard(),
      },
      "sync.open": {
        run: () => handleOpenFolderSync(),
      },
      "folderMerge.open": {
        run: () => handleOpenFolderMerge(),
      },
    },
    { view: "home" }
  );

  const selectedDef = useMemo(
    () => homeViews.find((v) => v.kind === selectedView) ?? homeViews[0],
    [homeViews, selectedView]
  );

  const handleOpenSnapshotCompare = useCallback(
    (snapshotRoot: string, liveRoot: string, verifyContent: boolean) => {
      const inputs: Partial<Record<InputSlot, SessionInput>> = {
        left: makeSessionInput("left", snapshotRoot, undefined, "folder"),
        right: makeSessionInput("right", liveRoot, undefined, "folder"),
      };
      const criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
        content: verifyContent ? "crc32" : "none",
        contentWhen: verifyContent ? "always" : "if-quick-same",
        overrideQuick: false,
      });
      const descriptor = createSession(inputs, {
        view: "folder",
        options: { criteria },
      });
      openTab(descriptor);
    },
    [openTab]
  );

  const handleOpenSaved = (s: SessionRecord) => {
    openSavedSession(s.id);
  };

  const filteredSessions = useMemo(
    () => searchSessions(sessions, sessionQuery),
    [sessions, sessionQuery]
  );
  const pinnedSessions = useMemo(() => {
    const pinnedTabSessionIds = new Set(tabs.filter((t) => t.pinned).map((t) => t.sessionId));
    return sessions.filter(
      (s) =>
        pinnedTabSessionIds.has(s.id) ||
        s.tags.some((tag) => tag.toLowerCase() === "pinned")
    );
  }, [sessions, tabs]);
  const recentSessions = useMemo(() => sessions.slice(0, 6), [sessions]);
  const lastSession = recentSessions[0] ?? null;

  return (
    <div
      ref={homeRootRef}
      data-testid="home-view"
      data-responsive-mode={responsiveMode}
      className="flex flex-col h-full bg-tc-bg text-tc-text overflow-x-hidden"
    >
      {/* Top bar — drag region on macOS, inset for traffic lights.
          No backdrop-filter: it breaks -webkit-app-region: drag in Electron. */}
      <div
        className={clsx(
          "app-drag flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-tc-border bg-tc-panel select-none",
          isMac() && "ps-[76px]",
          isCompact && "px-2"
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <CommandMenuBar />
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-tc-blue to-tc-accent shadow-md shadow-tc-blue/30">
            <img src="./twincraft.svg" alt="logo" className="w-6 h-6 rounded-md" />
          </div>
          <span className="text-[15px] font-semibold tracking-tight">{tr("app.name")}</span>
          <span className="rounded-full border border-tc-border bg-tc-panel px-2 py-0.5 text-[10px] font-medium text-tc-text-muted">
            v{__APP_VERSION__}
          </span>
        </div>
        <div className="app-no-drag flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="home-new-compare-btn"
            onClick={() => useLauncherStore.getState().openCompareDialog()}
            title={tr("home.topBar.compareTitle", { shortcut: "Cmd/Ctrl+N" })}
            className="toolbar-btn flex items-center gap-1 rounded-md border border-tc-border px-2 py-1 text-xs font-medium text-tc-text hover:border-tc-blue"
          >
            <FilePlus2 size={14} /> {tr("home.topBar.compare")}
          </button>
          <button
            type="button"
            data-testid="home-recipes-btn"
            onClick={() => useAutomationStore.getState().openRecipesModal()}
            title={tr("home.topBar.recipesTitle")}
            className="toolbar-btn flex items-center gap-1 rounded-md border border-tc-border px-2 py-1 text-xs font-medium text-tc-text hover:border-tc-blue"
          >
            <FileCode2 size={14} /> {tr("home.topBar.recipes")}
          </button>
          {tabs.length === 0 && (
            <>
              <button
                type="button"
                onClick={() => setActiveModal("sessions")}
                title={tr("home.topBar.sessionsTitle")}
                className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs text-tc-text-muted hover:text-tc-text"
              >
                <FolderKanban size={14} /> {tr("home.topBar.sessions")}
              </button>
              <button
                type="button"
                onClick={() => setActiveModal("workspaces")}
                title={tr("home.topBar.workspacesTitle")}
                className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs text-tc-text-muted hover:text-tc-text"
              >
                <Layers size={14} /> {tr("home.topBar.workspaces")}
              </button>
            </>
          )}
          <ActivityBadge compact />
          <button
            type="button"
            onClick={() => void executeAppCommand("palette.open")}
            data-testid="home-palette-btn"
            aria-label={tr("home.topBar.commandPaletteAria")}
            title={tr("home.topBar.commandPaletteTitle", {
              shortcut: isMac() ? "⌘⇧P" : "Ctrl+Shift+P",
            })}
            className="toolbar-btn rounded-md p-1.5 text-tc-text-muted hover:text-tc-text"
          >
            <Command size={18} />
          </button>
          <button
            type="button"
            onClick={() => useSettingsStore.getState().openSettings({ view: null, scope: "global" })}
            data-testid="home-settings-btn"
            aria-label={tr("common.action.openSettings")}
            title={tr("home.topBar.settingsTitle", { shortcut: "Cmd/Ctrl+," })}
            className="toolbar-btn rounded-md p-1.5 text-tc-text-muted hover:text-tc-text"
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
          <div className="mx-auto w-full max-w-3xl">
          <div className="animate-slide-in">
            <h1 className="text-2xl font-bold tracking-tight">
              <FormattedMessage
                id="home.hero.title"
                components={{
                  accent: (chunks) => <span className="gradient-text">{chunks}</span>,
                }}
              />
            </h1>
            <p className="mt-1 text-sm text-tc-text-muted">
              {tr("home.hero.subtitle")}
            </p>
            {lastSession && (
              <div
                data-testid="home-resume-last"
                className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-tc-border bg-tc-panel/70 px-3 py-2 text-xs"
              >
                <span className="truncate text-tc-text-muted">
                  <FormattedMessage
                    id="home.resume.lastComparison"
                    values={{ name: lastSession.name }}
                    components={{
                      strong: (chunks) => (
                        <strong className="font-medium text-tc-text">
                          <BidiText dir="auto">{chunks}</BidiText>
                        </strong>
                      ),
                    }}
                  />
                </span>
                <button
                  type="button"
                  data-testid="home-resume-last-btn"
                  onClick={() => handleOpenSaved(lastSession)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-tc-blue/10 px-2.5 py-1 font-medium text-tc-blue hover:bg-tc-blue/20"
                >
                  <Play size={11} className="rtl-flip" /> {tr("home.resume.button")}
                </button>
              </div>
            )}
          </div>

          <WhatsNewBanner />
          <WelcomePanel
            onChooseFiles={() => setSelectedView("text")}
            onChooseFolders={() => setSelectedView("folder")}
            onTrySample={handleTrySample}
          />

          <div
            className={clsx(
              "mt-6 grid gap-3",
              isCompact ? "grid-cols-1" : "grid-cols-[repeat(auto-fit,minmax(13rem,1fr))]"
            )}
          >
            {homeViews.map((v) => {
              const isActive = selectedDef?.kind === v.kind;
              return (
                <button
                  key={v.kind}
                  onClick={() => {
                    setSelectedView(v.kind);
                  }}
                  className={clsx(
                    "card-lift flex items-start gap-3 rounded-xl border p-3.5 text-start",
                    isActive
                      ? "border-tc-blue/50 bg-tc-blue/5 ring-2 ring-tc-blue/20"
                      : "border-tc-border bg-tc-panel/60 hover:border-tc-blue/40"
                  )}
                >
                  <div
                    className={clsx(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
                      viewTileBg(v.color)
                    )}
                  >
                    <ViewIcon name={v.icon} size={20} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">{v.label}</div>
                    <div className="mt-0.5 text-xs leading-snug text-tc-text-muted">{v.description}</div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Embedded Quick Compare / Compare launcher driven by shared CompareRequest model */}
          {selectedDef && (
            <CompareDialog
              variant="inline"
              mode={viewToCompareMode(selectedDef.kind)}
              onModeChange={(nextMode) => setSelectedView(modeToDefaultView(nextMode))}
              inlineTitle={selectedDef.label}
              onSlotValuesChange={setSlotValues}
              extraActions={
                selectedDef.kind === "folder" ? (
                  <>
                    <button
                      type="button"
                      data-testid="home-folder-sync-btn"
                      onClick={handleOpenFolderSync}
                      title={tr("sync.view.title")}
                      className="toolbar-btn flex items-center justify-center gap-1.5 rounded-md border border-tc-border px-2.5 py-1.5 text-xs font-medium text-tc-text hover:border-tc-blue"
                    >
                      <RefreshCw size={14} /> {tr("sync.view.title")}
                    </button>
                    <button
                      type="button"
                      data-testid="home-folder-merge-btn"
                      onClick={handleOpenFolderMerge}
                      title={tr("folderMerge.view.title")}
                      className="toolbar-btn flex items-center justify-center gap-1.5 rounded-md border border-tc-border px-2.5 py-1.5 text-xs font-medium text-tc-text hover:border-tc-blue"
                    >
                      <FolderGit2 size={14} /> {tr("folderMerge.view.title")}
                    </button>
                    <button
                      type="button"
                      data-testid="home-new-snapshot-btn"
                      onClick={() => setShowCaptureSnapshot(true)}
                      title={tr("home.actions.newSnapshotTitle")}
                      className="toolbar-btn flex items-center justify-center gap-1.5 rounded-md border border-tc-border px-2.5 py-1.5 text-xs font-medium text-tc-text hover:border-tc-blue"
                    >
                      <Camera size={14} /> {tr("home.actions.newSnapshot")}
                    </button>
                    <button
                      type="button"
                      data-testid="home-compare-snapshot-btn"
                      onClick={() => setShowCompareSnapshot(true)}
                      title={tr("home.actions.compareSnapshotTitle")}
                      className="toolbar-btn flex items-center justify-center gap-1.5 rounded-md border border-tc-border px-2.5 py-1.5 text-xs font-medium text-tc-text hover:border-tc-blue"
                    >
                      <ShieldCheck size={14} /> {tr("home.actions.compareSnapshot")}
                    </button>
                  </>
                ) : selectedDef.kind === "text" ? (
                  <button
                    type="button"
                    data-testid="home-compare-clipboard-btn"
                    onClick={() => void handleCompareWithClipboard()}
                    title={tr("home.actions.compareClipboardTitle")}
                    className="toolbar-btn flex items-center justify-center gap-1.5 rounded-md border border-tc-border px-2.5 py-1.5 text-xs font-medium text-tc-text hover:border-tc-blue"
                  >
                    <ClipboardPaste size={14} /> {tr("home.actions.compareClipboard")}
                  </button>
                ) : undefined
              }
            />
          )}
          </div>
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
            label={tr("home.sidebar.resizeLabel")}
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
            "shrink-0 flex flex-col gap-4 bg-tc-panel/40 p-4 backdrop-blur-sm",
            isCompact
              ? "w-full border-t border-tc-border"
              : "overflow-hidden border-s border-tc-border"
          )}
        >
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-tc-text-muted">
                <Star size={12} /> {tr("home.sidebar.savedSessions", { count: sessions.length })}
              </h3>
              <button
                type="button"
                onClick={() => setActiveModal("sessions")}
                className="text-[11px] font-medium text-tc-blue hover:underline"
              >
                {tr("home.sidebar.manage")}
              </button>
            </div>

            {sessions.length > 0 && (
              <div className="relative mb-2">
                <Search
                  size={12}
                  className="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-tc-text-muted"
                />
                <input
                  type="search"
                  value={sessionQuery}
                  onChange={(e) => setSessionQuery(e.target.value)}
                  placeholder={tr("home.sidebar.filterPlaceholder")}
                  aria-label={tr("home.sidebar.filterAria")}
                  className="w-full rounded-md border border-tc-border bg-tc-bg py-1 ps-7 pe-2 text-xs outline-none focus:border-tc-blue"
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

          {pinnedSessions.length > 0 && (
            <div className="shrink-0" data-testid="home-pinned-sessions">
              <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-tc-text-muted">
                <Pin size={12} /> {tr("home.sidebar.pinned")}
              </h3>
              <div className="space-y-1">
                {pinnedSessions.map((s) => {
                  const def = getView(s.descriptor.view, { includeDisabled: true });
                  return (
                    <button
                      type="button"
                      key={s.id}
                      className="flex w-full cursor-pointer items-center text-start gap-2 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:border-tc-border hover:bg-tc-panel"
                      onClick={() => handleOpenSaved(s)}
                    >
                      <div className={clsx("flex h-5 w-5 shrink-0 items-center justify-center rounded", viewTileBg(def?.color))}>
                        <ViewIcon name={def?.icon ?? "FileText"} size={11} />
                      </div>
                      <span className="flex-1 truncate text-xs font-medium">
                        <BidiText dir="auto">{s.name}</BidiText>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="shrink-0">
            <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-tc-text-muted">
              <Clock size={12} /> {tr("home.sidebar.recent")}
            </h3>
            {recentSessions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-tc-border px-3 py-4 text-center text-xs italic text-tc-text-muted">
                {tr("home.sidebar.noRecent")}
              </p>
            ) : (
              <div className="space-y-1">
                {recentSessions.map((s) => {
                  const def = getView(s.descriptor.view, { includeDisabled: true });
                  const alive = sessionInputsAlive(s.descriptor);
                  return (
                    <button
                      type="button"
                      key={s.id}
                      className={clsx(
                        "flex w-full cursor-pointer items-center text-start gap-2 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:border-tc-border hover:bg-tc-panel",
                        !alive && "opacity-60"
                      )}
                      onClick={() => handleOpenSaved(s)}
                      title={alive ? undefined : tr("home.sidebar.staleFilesTitle")}
                    >
                      <div className={clsx("flex h-5 w-5 shrink-0 items-center justify-center rounded", viewTileBg(def?.color))}>
                        <ViewIcon name={def?.icon ?? "FileText"} size={11} />
                      </div>
                      <span className="flex-1 truncate text-xs">
                        <BidiText dir="auto">{s.name}</BidiText>
                      </span>
                      {s.locked && <Lock size={10} className="shrink-0 text-amber-600 dark:text-amber-400" />}
                      <span className="text-[10px] text-tc-text-muted">
                        {formatDate(s.updatedAt, { dateStyle: "short" })}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
      {showCaptureSnapshot && (
        <CaptureSnapshotModal
          initialRoot={slotValues.left?.trim() || ""}
          onClose={() => setShowCaptureSnapshot(false)}
          onCompareWithLive={handleOpenSnapshotCompare}
        />
      )}
      {showCompareSnapshot && (
        <CompareSnapshotModal
          initialLivePath={slotValues.right?.trim() || slotValues.left?.trim() || ""}
          onClose={() => setShowCompareSnapshot(false)}
          onOpenFolderCompare={handleOpenSnapshotCompare}
        />
      )}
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
