import React from 'react'
import i18n from 'i18next'

interface Props {
  children: React.ReactNode
  /** Aendert sich dieser Schluessel (z.B. Route-Pfad), setzt sich die Boundary automatisch zurueck. */
  resetKey?: string
}

interface State {
  error: Error | null
}

/**
 * Letzte Verteidigungslinie gegen weisse Bildschirme: faengt Render-Fehler,
 * loggt sie in den Main-Prozess und bietet einen Neustart der Ansicht an.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidUpdate(prevProps: Props): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    window.api?.logs
      .write('error', 'ErrorBoundary', error.message, {
        stack: error.stack,
        componentStack: info.componentStack
      })
      .catch(() => {
        /* Logging darf nie selbst crashen */
      })
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div
          role="alert"
          className="flex h-full min-h-[20rem] flex-col items-center justify-center gap-4 bg-brand-dark p-8 text-center"
        >
          <h1 className="text-xl font-bold text-brand-red">{i18n.t('errorBoundary.title')}</h1>
          <p className="max-w-md text-sm text-brand-text-dim">
            {i18n.t('errorBoundary.description')}
          </p>
          <p className="max-w-md break-words font-mono text-xs text-brand-text-dim">
            {this.state.error.message}
          </p>
          <button
            type="button"
            onClick={() => {
              // Zuerst auf die Startseite navigieren, dann im naechsten Frame
              // den Fehlerzustand loeschen - sonst rendert die kaputte Route
              // synchron noch einmal und stuerzt sofort erneut ab.
              window.location.hash = '#/'
              requestAnimationFrame(() => {
                this.setState({ error: null })
              })
            }}
            className="rounded-xl bg-brand-cyan px-4 py-2 text-sm font-semibold text-brand-dark transition-colors hover:bg-brand-cyan-dim"
          >
            {i18n.t('errorBoundary.home')}
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
