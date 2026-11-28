import { lazy, Suspense, type ComponentType, type LazyExoticComponent } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { getView, type SessionDescriptor, type ViewDefinition, type ViewProps } from "@/lib/views";
import { useLayoutStore } from "@/stores/layoutStore";

const lazyCache = new WeakMap<ViewDefinition, LazyExoticComponent<ComponentType<ViewProps>>>();

function getLazyView(def: ViewDefinition): LazyExoticComponent<ComponentType<ViewProps>> {
  let cached = lazyCache.get(def);
  if (!cached) {
    cached = lazy(() => def.load());
    lazyCache.set(def, cached);
  }
  return cached;
}

export interface SessionRouterProps {
  session: SessionDescriptor;
  onUpdateSession: (patch: Partial<SessionDescriptor>) => void;
  onOpen: (session: SessionDescriptor) => void;
  onClose: () => void;
}

export function SessionRouter({
  session,
  onUpdateSession,
  onOpen,
  onClose,
}: SessionRouterProps) {
  const viewDef = getView(session.view);

  if (!viewDef) {
    return (
      <div
        role="alert"
        className="flex h-full flex-col items-center justify-center gap-3 bg-tc-bg p-8 text-center text-tc-text"
      >
        <h1 className="text-lg font-semibold">Unavailable view</h1>
        <p className="max-w-md text-sm text-tc-text-muted">
          The view <code className="font-mono">{session.view}</code> is not registered or is currently disabled.
        </p>
        <button
          onClick={onClose}
          className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white"
        >
          Close session
        </button>
      </div>
    );
  }

  const LazyView = getLazyView(viewDef);

  return (
    <ErrorBoundary
      key={session.id}
      onReset={onClose}
      resetLabelKey="feedback.action.closeSession"
      showRetry
      sessionId={session.id}
      sessionView={session.view}
      sessionTitle={session.title}
      onResetSessionState={() => {
        useLayoutStore.getState().resetLayout(session.view, session.id);
        onUpdateSession({ options: {} });
      }}
    >
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center bg-tc-bg text-sm text-tc-text-muted">
            Loading {viewDef.label}…
          </div>
        }
      >
        <LazyView
          key={session.id}
          session={session}
          onUpdateSession={onUpdateSession}
          onOpen={onOpen}
        />
      </Suspense>
    </ErrorBoundary>
  );
}
