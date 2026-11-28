import { Component, type ErrorInfo, type ReactNode } from "react";
import { subscribeLocale } from "@/lib/i18n";
import {
  activityStore,
  appLogger,
  copyAppDiagnostics,
  redactText,
  saveCrashSnapshot,
  tf,
  toAppError,
} from "@/lib/feedback";

export interface ErrorBoundaryProps {
  children: ReactNode;
  onReset: () => void;
  /** Feedback message key for the primary reset button (defaults to "Go Home"). */
  resetLabelKey?: string;
  /** Show an in-place "Retry" button in addition to Reload. */
  showRetry?: boolean;
  onRetry?: () => void;
  /** Optional session ID & view metadata saved in crash snapshot before resetting. */
  sessionId?: string;
  sessionView?: string;
  sessionTitle?: string;
  /** Optional callback to reset session view/layout state while preserving files. */
  onResetSessionState?: () => void;
}

interface State {
  error: Error | null;
  attempt: number;
  copied?: boolean;
}

/**
 * Isolates render crashes so one broken view cannot blank the application (#35).
 *
 * - Normalizes caught errors via `toAppError` and never displays raw stack traces
 *   as the primary message (technical detail is collapsed by default and redacted).
 * - Saves a bounded crash snapshot before resetting session state.
 * - Offers Go Home / Close session, Retry, Reload, Copy diagnostics, and Reset session state.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { error: null, attempt: 0, copied: false };

  private unsubscribeLocale: (() => void) | null = null;

  componentDidMount(): void {
    // The fallback reads translated text at render time; re-render when the locale changes.
    this.unsubscribeLocale = subscribeLocale(() => this.forceUpdate());
  }

  componentWillUnmount(): void {
    this.unsubscribeLocale?.();
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, copied: false };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const appErr = toAppError(error, {
      operation: "render",
      sessionId: this.props.sessionId,
    });

    appLogger.error("render.crash", {
      code: appErr.code,
      sessionId: this.props.sessionId,
      message: appErr.detail ?? appErr.message,
    });

    saveCrashSnapshot({
      savedAt: Date.now(),
      sessionId: this.props.sessionId,
      view: this.props.sessionView,
      title: this.props.sessionTitle,
      errorCode: appErr.code,
    });

    activityStore.push({
      severity: "critical",
      category: "system",
      titleKey: "feedback.render.crash",
      messageKey: appErr.messageKey,
      values: appErr.values,
      detail: redactText(
        [
          appErr.detail ?? error.message,
          info.componentStack
            ? `Component stack:${info.componentStack.split("\n").slice(0, 6).join("\n")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n")
      ),
      code: appErr.code,
      sessionId: this.props.sessionId,
      dedupeKey: `render-crash:${appErr.code}:${this.props.sessionId ?? "root"}`,
      sticky: true,
      toast: false,
      actions: [
        {
          id: "crash-copy-diagnostics",
          labelKey: "feedback.action.copyDiagnostics",
          kind: "primary",
          recoveryKind: "contact-support",
        },
        {
          id: "crash-reset-view",
          labelKey: "feedback.action.resetView",
          kind: "secondary",
          recoveryKind: "reset-view",
        },
      ],
    });
  }

  private reset = () => {
    this.props.onReset();
    this.setState({ error: null, copied: false });
  };

  private retry = () => {
    this.props.onRetry?.();
    this.setState((prev) => ({ error: null, attempt: prev.attempt + 1, copied: false }));
  };

  private resetSessionState = () => {
    const { error } = this.state;
    const appErr = error
      ? toAppError(error, { operation: "render", sessionId: this.props.sessionId })
      : null;
    saveCrashSnapshot({
      savedAt: Date.now(),
      sessionId: this.props.sessionId,
      view: this.props.sessionView,
      title: this.props.sessionTitle,
      errorCode: appErr?.code ?? "ERR_INTERNAL",
    });
    this.props.onResetSessionState?.();
    this.setState((prev) => ({ error: null, attempt: prev.attempt + 1, copied: false }));
  };

  private copyDiagnostics = () => {
    void copyAppDiagnostics({ includeFullPaths: false }).then((ok) => {
      if (ok) {
        this.setState({ copied: true });
      }
    });
  };

  render() {
    const { error, attempt, copied } = this.state;
    if (!error) {
      return attempt === 0 ? (
        this.props.children
      ) : (
        <div key={attempt} className="h-full w-full">
          {this.props.children}
        </div>
      );
    }

    const { resetLabelKey = "feedback.action.goHome", showRetry = false } = this.props;
    const appErr = toAppError(error, {
      operation: "render",
      sessionId: this.props.sessionId,
    });
    const safeDetail = redactText(error.message.split("\n")[0] || appErr.message);

    return (
      <div
        role="alert"
        data-testid="error-boundary-fallback"
        className="flex h-full flex-col items-center justify-center gap-3 bg-tc-bg p-8 text-center text-tc-text"
      >
        <span
          data-testid="error-boundary-code"
          className="rounded-full border border-tc-border bg-tc-panel px-2.5 py-0.5 font-mono text-[11px] text-tc-text-muted"
        >
          {appErr.code}
        </span>
        <h1 className="text-lg font-semibold">{tf("feedback.boundary.title")}</h1>
        <p className="max-w-lg text-sm text-tc-text-muted">
          {tf("feedback.boundary.message")}
        </p>

        <details
          data-testid="error-boundary-details"
          className="w-full max-w-2xl rounded border border-tc-border bg-tc-panel p-2.5 text-left text-xs"
        >
          <summary className="cursor-pointer select-none font-medium text-tc-text-muted hover:text-tc-text">
            {tf("feedback.panel.technicalDetail")}
          </summary>
          <pre className="mt-2 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-tc-text">
            {safeDetail}
          </pre>
        </details>

        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            data-testid="error-boundary-reset-btn"
            onClick={this.reset}
            className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white"
          >
            {tf(resetLabelKey)}
          </button>
          {showRetry && (
            <button
              type="button"
              data-testid="error-boundary-retry-btn"
              onClick={this.retry}
              className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
            >
              {tf("feedback.action.retry")}
            </button>
          )}
          <button
            type="button"
            data-testid="error-boundary-reload-btn"
            onClick={() => window.location.reload()}
            className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
          >
            {tf("feedback.action.reload")}
          </button>
          <button
            type="button"
            data-testid="error-boundary-reset-state-btn"
            onClick={this.resetSessionState}
            className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
          >
            {tf("feedback.action.resetSession")}
          </button>
          <button
            type="button"
            data-testid="error-boundary-copy-diagnostics-btn"
            onClick={this.copyDiagnostics}
            className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
          >
            {copied
              ? tf("feedback.panel.diagnosticsCopied")
              : tf("feedback.action.copyDiagnostics")}
          </button>
        </div>
      </div>
    );
  }
}
