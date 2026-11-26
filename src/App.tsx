import { CommandRuntime } from "@/components/commands";
import { CompareDialog, useLauncherEntryPoints } from "@/components/compare";
import { DirtyCloseDialog } from "@/components/DirtyCloseDialog";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { FileInfoDialog } from "@/components/info";
import { useLayoutEntryPoints } from "@/components/layout";
import { SessionManagerModal } from "@/components/SessionManagerModal";
import { SessionRouter } from "@/components/SessionRouter";
import { SettingsDialog, useSettingsEntryPoints } from "@/components/settings";
import { StorageNoticeBanner } from "@/components/StorageNoticeBanner";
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

  useSettingsEntryPoints();
  useLayoutEntryPoints();
  useLauncherEntryPoints();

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
          <CommandRuntime />
          <CompareDialog />
          <FileInfoDialog />
        </div>
      </ErrorBoundary>
    </ThemeProvider>
  );
}
