import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** Shown instead of the default panel. */
  fallback?: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Catches render-time crashes so one broken screen doesn't blank the whole
 * app. This matters more than usual here: during migration the shell is
 * shared, and a white screen would strand the user with no navigation back to
 * the legacy pages that still work.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // No error reporting service is wired up yet. Until one is, the console
    // is the only record — don't swallow it.
    console.error('[ui] Unhandled render error:', error, info.componentStack);
  }

  reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback;

    return (
      <div className="card">
        <h2 className="page-title">Something went wrong on this screen</h2>
        <p className="muted" style={{ margin: '8px 0 12px' }}>
          The rest of the app is still working. You can retry this screen, or
          go back to the main menu.
        </p>
        <pre className="error-pre">{error.message}</pre>
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="btn btn-primary" onClick={this.reset}>
            Retry
          </button>
          <a className="btn" href="/dashboard">
            Back to dashboard
          </a>
        </div>
      </div>
    );
  }
}
