import { ErrorBoundary } from "@/components/ErrorBoundary";
import { SessionRouter } from "@/components/SessionRouter";
import { ThemeProvider } from "@/components/ThemeProvider";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { Home } from "@/views/Home";

export default function App() {
  const navigation = useAppStore((s) => s.navigation);
  const openSession = useAppStore((s) => s.openSession);
  const updateActiveSession = useAppStore((s) => s.updateActiveSession);
  const closeSession = useAppStore((s) => s.closeSession);
  const activeSession = activeSessionOf(navigation);

  return (
    <ThemeProvider>
      <ErrorBoundary onReset={closeSession}>
        <div className="h-full w-full">
          {activeSession === null ? (
            <Home />
          ) : (
            <SessionRouter
              session={activeSession}
              onUpdateSession={updateActiveSession}
              onOpen={openSession}
              onClose={closeSession}
            />
          )}
        </div>
      </ErrorBoundary>
    </ThemeProvider>
  );
}
