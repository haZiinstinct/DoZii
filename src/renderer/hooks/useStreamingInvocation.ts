import { useCallback, useEffect, useMemo, useRef } from 'react'
import i18n from '@/i18n'

/**
 * A tiny event-bridge abstraction. The preload API exposes `onChunk`,
 * `onComplete`, `onError` functions that register an IPC listener and return
 * an unsubscribe callback. This hook centralizes the lifecycle so:
 *
 * - Listeners are removed synchronously on complete/error (no setTimeout race)
 * - Listeners are always removed on component unmount (no leaks on navigation)
 * - Multiple streams on the same component don't stack up (previous run's
 *   listeners are removed before the next run's are registered)
 *
 * Jeder Lauf hat eine eigene ID, die der Hauptprozess an jedes Event haengt.
 * Events fremder Laeufe werden verworfen: ohne das landeten nach einem
 * Moduswechsel die Reste der alten Analyse im Text der neuen, und deren
 * "complete" beendete die neue vorzeitig.
 */

type RunListener<T> = (value: T, runId?: string) => void

export interface StreamChannel<TComplete, TPhase = never> {
  onChunk: (cb: RunListener<string>) => () => void
  onComplete: (cb: RunListener<TComplete>) => () => void
  onError: (cb: RunListener<string>) => () => void
  onPhase?: (cb: RunListener<TPhase>) => () => void
  onReset?: (cb: RunListener<void>) => () => void
  /** Bricht den Lauf mit dieser ID im Hauptprozess ab. */
  abort: (runId?: string) => Promise<void>
}

export interface StreamHandlers<TComplete, TPhase = never> {
  onChunk: (chunk: string) => void
  onComplete: (result: TComplete) => void
  onError: (error: string) => void
  onPhase?: (phase: TPhase) => void
  onReset?: () => void
}

export function useStreamingInvocation<TComplete = unknown, TPhase = never>(
  channel: StreamChannel<TComplete, TPhase>
) {
  // Track removers for the currently-registered listeners
  const removersRef = useRef<Array<() => void>>([])
  /** ID des laufenden Durchgangs, null = keiner. */
  const runIdRef = useRef<string | null>(null)

  const cleanup = useCallback(() => {
    for (const remove of removersRef.current) {
      try {
        remove()
      } catch (err) {
        window.api.logs
          .write('warn', 'useStreamingInvocation', 'Failed to remove IPC listener', {
            error: err instanceof Error ? err.message : String(err)
          })
          .catch(() => {
            /* logging itself shouldn't block cleanup */
          })
      }
    }
    removersRef.current = []
  }, [])

  // Beim Unmount nicht nur die Listener entfernen, sondern auch den Lauf im
  // Hauptprozess abbrechen. Sonst laeuft die alte Analyse weiter, belegt das
  // Modell und schreibt am Ende ein Ergebnis, das niemand angefordert hat.
  useEffect(() => {
    return () => {
      cleanup()
      const running = runIdRef.current
      if (running) {
        runIdRef.current = null
        void channel.abort(running)
      }
    }
  }, [cleanup, channel])

  /** Bricht den laufenden Durchgang ab (Stopp-Knopf). */
  const abort = useCallback(async () => {
    const running = runIdRef.current
    if (running) await channel.abort(running)
  }, [channel])

  const run = useCallback(
    async (
      invoke: (runId: string) => Promise<unknown>,
      handlers: StreamHandlers<TComplete, TPhase>
    ) => {
      // Ein noch laufender Durchgang wird abgebrochen, bevor der neue startet.
      const previous = runIdRef.current
      cleanup()
      if (previous) void channel.abort(previous)

      const runId = crypto.randomUUID()
      runIdRef.current = runId
      const isOwn = (id?: string): boolean => id === runId && runIdRef.current === runId
      // WICHTIG: cleanup() NUR ausfuehren, wenn dieser Lauf noch der aktive ist!
      // Sonst entfernt ein spaet rejectender Vorgaenger-Lauf die Listener des neuen Laufs.
      const finish = (): void => {
        if (runIdRef.current !== runId) return
        runIdRef.current = null
        cleanup()
      }

      const removers = [
        channel.onChunk((chunk, id) => {
          if (isOwn(id)) handlers.onChunk(chunk)
        }),
        channel.onComplete((result, id) => {
          if (!isOwn(id)) return
          finish()
          handlers.onComplete(result)
        }),
        channel.onError((err, id) => {
          if (!isOwn(id)) return
          finish()
          handlers.onError(err)
        })
      ]
      if (channel.onPhase && handlers.onPhase) {
        const onPhase = handlers.onPhase
        removers.push(
          channel.onPhase((phase, id) => {
            if (isOwn(id)) onPhase(phase)
          })
        )
      }
      if (channel.onReset && handlers.onReset) {
        const onReset = handlers.onReset
        removers.push(
          channel.onReset((_v, id) => {
            if (isOwn(id)) onReset()
          })
        )
      }
      removersRef.current = removers

      try {
        await invoke(runId)
        // Der Hauptprozess sendet complete/error vor der Rueckgabe. Kam keins
        // davon an, haengt die Oberflaeche sonst im Ladezustand fest.
        if (runIdRef.current === runId) {
          finish()
          handlers.onError(
            i18n.t('analysis.noResult', {
              defaultValue: 'Der Lauf wurde ohne Ergebnis beendet.'
            })
          )
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        window.api.logs
          .write('error', 'useStreamingInvocation', 'Invoke failed', {
            error: message
          })
          .catch(() => {
            /* non-critical */
          })
        const own = runIdRef.current === runId
        finish()
        if (own) {
          try {
            handlers.onError(message)
          } catch {
            /* handler itself should not prevent cleanup */
          }
        }
      }
    },
    [channel, cleanup]
  )

  return useMemo(() => ({ run, abort, cleanup }), [run, abort, cleanup])
}
