import { DirtyCloseDialog } from "@/components/DirtyCloseDialog";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useLayoutEntryPoints } from "@/components/layout";
import { SessionManagerModal } from "@/components/SessionManagerModal";
import { SessionRouter } from "@/components/SessionRouter";
import { SettingsDialog, useSettingsEntryPoints } from "@/components/settings";
import { StorageNoticeBanner } from "@/components/StorageNoticeBanner";
import { useTabKeyboardShortcuts } from "@/components/TabBar";
import { ThemeProvider } from "@/components/ThemeProvider";
import { WorkspaceManagerModal } from "@/components/WorkspaceManagerModal";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { Home } from "@/views/Home";

export default function App() {
  const navigation = useAppStore((s) => s.navigation);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const openSession = useAppStore((s) => s.openSession);
  const updateActiveSession = useAppStore((s) => s.updateActiveSession);
  const closeSession = useAppStore((s) => s.closeSession);
  const activeSession = activeSessionOf(navigation);

  useTabKeyboardShortcuts();
  useSettingsEntryPoints();
  useLayoutEntryPoints();

  return (
    <ThemeProvider>
      <ErrorBoundary onReset={closeSession}>
        <div className="flex h-full w-full flex-col overflow-hidden">
          <StorageNoticeBanner />
          <div className="min-h-0 flex-1 overflow-hidden">
            {activeSession === null ? (
              <Home />
            ) : (
              <SessionRouter
                key={`${activeTabId ?? "nav"}:${activeSession.id}`}
                session={activeSession}
                onUpdateSession={updateActiveSession}
                onOpen={openSession}
                onClose={closeSession}
              />
            )}
          </div>
          <DirtyCloseDialog />
          <SessionManagerModal />
          <WorkspaceManagerModal />
          <SettingsDialog />
        </div>
      </ErrorBoundary>
    </ThemeProvider>
  );
}
