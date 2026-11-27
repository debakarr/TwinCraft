import { RecipesModal, useRecipeEntryPoints } from "@/components/automation";
import { FormatManager, useFormatEntryPoints } from "@/components/formats";
import { LaunchHost } from "@/components/launch";
import { CommandRuntime } from "@/components/commands";
import { CompareDialog, useLauncherEntryPoints } from "@/components/compare";
import { DirtyCloseDialog } from "@/components/DirtyCloseDialog";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ActivityPanelHost, ToastHost } from "@/components/feedback";
import { FileInfoDialog } from "@/components/info";
import { useLayoutEntryPoints } from "@/components/layout";
import { SessionManagerModal } from "@/components/SessionManagerModal";
import { SessionRouter } from "@/components/SessionRouter";
import { SettingsDialog, useSettingsEntryPoints } from "@/components/settings";
import { ReportDialogHost } from "@/components/report";
import { StorageNoticeBanner } from "@/components/StorageNoticeBanner";
import { ThemeProvider } from "@/components/ThemeProvider";
import { I18nProvider } from "@/lib/i18n";
import { WorkspaceManagerModal } from "@/components/WorkspaceManagerModal";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { useLayoutStore } from "@/stores/layoutStore";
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
  useRecipeEntryPoints();
  useFormatEntryPoints();

  const handleResetSessionState = () => {
    const view = activeSession?.view ?? "home";
    useLayoutStore.getState().resetLayout(view, activeSession?.id);
    if (activeSession) {
      updateActiveSession({ options: {} });
    }
  };

  return (
    <I18nProvider>
      <ThemeProvider>
        <ErrorBoundary
          onReset={closeSession}
          resetLabel="Go Home"
          sessionId={activeSession?.id}
          sessionView={activeSession?.view}
          sessionTitle={activeSession?.title}
          onResetSessionState={handleResetSessionState}
        >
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
            <ActivityPanelHost />
            <ToastHost />
            <DirtyCloseDialog />
            <SessionManagerModal />
            <WorkspaceManagerModal />
            <SettingsDialog />
            <CommandRuntime />
            <CompareDialog />
            <FileInfoDialog />
            <ReportDialogHost />
            <RecipesModal />
            <FormatManager />
            <LaunchHost />
          </div>
        </ErrorBoundary>
      </ThemeProvider>
    </I18nProvider>
  );
}
