import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  /** Label shown in the fallback banner (e.g. "Settings" or "This view"). */
  label?: string;
  /** Changing this key automatically clears a caught error (e.g. switching routes or tabs). */
  resetKey?: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/** Catches render-time exceptions so one broken view or section never blanks the whole window. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ui] render error in ${this.props.label ?? 'view'}:`, error, info.componentStack);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  override render(): ReactNode {
    if (this.state.error) {
      const label = this.props.label ?? 'This section';
      return (
        <div className="callout callout-danger stack" style={{ margin: 12, gap: 8 }}>
          <div>
            <strong>{label} failed to render.</strong>
          </div>
          <div className="small mono" style={{ overflowWrap: 'anywhere' }}>
            {this.state.error.message || String(this.state.error)}
          </div>
          <div>
            <button type="button" className="btn btn-sm" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
