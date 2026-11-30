import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  hasError: boolean
  message: string
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' }

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || 'An unexpected rendering error occurred.'
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[VNStation] Uncaught UI error:', error, info.componentStack)
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children
    return (
      <div
        role="alert"
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: 32,
          background: 'var(--bg, #0c0e1c)',
          color: 'var(--text, #f1f4ff)',
          fontFamily: 'system-ui, -apple-system, sans-serif'
        }}
      >
        <div
          style={{
            maxWidth: 460,
            padding: 28,
            borderRadius: 16,
            background: 'var(--surface, #14182d)',
            border: '1px solid var(--border, rgba(157, 180, 255, 0.2))'
          }}
        >
          <h1 style={{ margin: '0 0 8px', fontSize: 20 }}>Something went wrong</h1>
          <p style={{ margin: '0 0 18px', fontSize: 14, opacity: 0.85, lineHeight: 1.5 }}>
            {this.state.message}
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => this.setState({ hasError: false, message: '' })}
            >
              Try Again
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => window.location.reload()}
            >
              Reload Window
            </button>
          </div>
        </div>
      </div>
    )
  }
}
