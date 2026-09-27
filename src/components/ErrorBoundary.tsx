import { Component, type ErrorInfo, type ReactNode } from "react";

interface State {
  error: Error | null;
}

/**
 * Last line of defence against a render crash leaving a blank window.
 * Offers to return Home (which clears the active comparison — the usual
 * culprit being a persisted view that can no longer render) or to reload.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; onReset: () => void }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Unhandled render error", error, info.componentStack);
  }

  private reset = () => {
    this.props.onReset();
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 bg-bc-bg p-8 text-center text-bc-text">
        <h1 className="text-lg font-semibold">Something went wrong</h1>
        <p className="max-w-lg text-sm text-bc-text-muted">
          Diverge hit an unexpected error. Your files on disk were not changed.
        </p>
        <pre className="max-w-2xl overflow-auto rounded border border-bc-border bg-bc-panel p-3 text-left text-xs">
          {error.message}
        </pre>
        <div className="flex gap-2">
          <button onClick={this.reset} className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white">
            Back to Home
          </button>
          <button onClick={() => window.location.reload()} className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm">
            Reload
          </button>
        </div>
      </div>
    );
  }
}
