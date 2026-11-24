import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
  onReset: () => void;
  /** Label for the primary reset button (defaults to "Back to Home"). */
  resetLabel?: string;
  /** Show an in-place "Retry" button instead of full-page reload. */
  showRetry?: boolean;
  onRetry?: () => void;
}

interface State {
  error: Error | null;
  attempt: number;
}

/**
 * Isolates render crashes so one broken view cannot blank the application.
 * Used both at the app root and per comparison session.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Unhandled render error", error, info.componentStack);
  }

  private reset = () => {
    this.props.onReset();
    this.setState({ error: null });
  };

  private retry = () => {
    this.props.onRetry?.();
    this.setState((prev) => ({ error: null, attempt: prev.attempt + 1 }));
  };

  render() {
    const { error, attempt } = this.state;
    if (!error) {
      return attempt === 0 ? this.props.children : <div key={attempt} className="h-full w-full">{this.props.children}</div>;
    }
    const { resetLabel = "Back to Home", showRetry = false } = this.props;
    return (
      <div
        role="alert"
        className="flex h-full flex-col items-center justify-center gap-3 bg-bc-bg p-8 text-center text-bc-text"
      >
        <h1 className="text-lg font-semibold">Something went wrong</h1>
        <p className="max-w-lg text-sm text-bc-text-muted">
          Diverge hit an unexpected error. Your files on disk were not changed.
        </p>
        <pre className="max-w-2xl overflow-auto rounded border border-bc-border bg-bc-panel p-3 text-left text-xs">
          {error.message}
        </pre>
        <div className="flex gap-2">
          <button
            onClick={this.reset}
            className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white"
          >
            {resetLabel}
          </button>
          {showRetry ? (
            <button
              onClick={this.retry}
              className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
            >
              Retry
            </button>
          ) : (
            <button
              onClick={() => window.location.reload()}
              className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
            >
              Reload
            </button>
          )}
        </div>
      </div>
    );
  }
}
