import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "./i18n.ts";

interface Props {
  children: ReactNode;
  /** Optional reset trigger (e.g. active session id); changing it clears a caught error. */
  resetKey?: string | number;
  /** Compact inline fallback for panels/dialogs instead of a full-screen card. */
  inline?: boolean;
}

interface State {
  error: Error | null;
}

/** Catches render/lazy-chunk errors so one broken message, panel or chunk never white-screens the app. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[claude-ui] render error:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const retry = () => this.setState({ error: null });
    const reload = () => location.reload();
    if (this.props.inline) {
      return (
        <div role="alert" data-testid="error-boundary" className="flex flex-col items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-foreground">
          <p className="font-medium text-destructive">{error.message || t("common.error")}</p>
          <div className="flex gap-2">
            <button type="button" onClick={retry} className="rounded border bg-background px-2 py-1 text-xs hover:bg-accent">
              {t("common.retry")}
            </button>
          </div>
        </div>
      );
    }
    return (
      <div role="alert" data-testid="error-boundary" className="flex min-h-dvh items-center justify-center bg-background p-6 text-foreground">
        <div className="w-full max-w-md space-y-3 rounded-2xl border bg-card p-6 shadow-raised">
          <h1 className="font-semibold text-base text-destructive">{t("common.error")}</h1>
          <p className="break-words text-muted-foreground text-xs">{error.message}</p>
          <div className="flex gap-2 pt-1">
            <button type="button" onClick={retry} className="rounded-md border bg-background px-3 py-1.5 text-xs hover:bg-accent">
              {t("common.retry")}
            </button>
            <button type="button" onClick={reload} className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground text-xs hover:opacity-90">
              {t("common.reload")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
