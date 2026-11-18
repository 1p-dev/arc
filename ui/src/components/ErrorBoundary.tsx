import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** Rendered instead of the children when they throw. Defaults to nothing. */
  fallback?: ReactNode;
  /** Tag for the console error, e.g. "sidebar-folders". */
  label?: string;
  /**
   * Clears a caught error when it changes, so the children get another try. For a subtree whose failure comes from
   * what it was handed (a row whose message is not there yet), not from its own code.
   */
  resetKey?: unknown;
}

interface State {
  hasError: boolean;
  resetKey: unknown;
}

/**
 * Wrap any subtree whose failure must not take the app down: React unmounts the
 * whole tree on an uncaught render error, so one bad node in the sidebar would
 * otherwise blank the sidebar.
 *
 * Only catches render/lifecycle errors. Event-handler errors still need
 * guarding at the call site.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<State> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { hasError: false, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    try {
      console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ""}]`, error, info.componentStack);
    } catch {
      /* ignore logging failures */
    }
  }

  render() {
    if (this.state.hasError) return this.props.fallback ?? null;
    return this.props.children;
  }
}
