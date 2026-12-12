import { useEffect, useState, useCallback, useRef } from 'react'
import type { SystemMetrics } from '@shared/types'

const ACTIVE_POLL_MS = 3000
const IDLE_POLL_MS = 6000

/**
 * Poll the main-process for live system metrics (CPU load, RAM, loaded models,
 * active stream count). Adapts cadence (3s active / 6s idle), deduplicates
 * in-flight calls, and pauses when window loses focus to save battery.
 */
export function useSystemMetrics() {
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const activeRef = useRef(false)

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    try {
      const result = await window.api.system.getMetrics()
      if (mountedRef.current) {
        activeRef.current = result.activeStreamCount > 0
        setMetrics(result)
      }
    } catch {
      // Silent - metrics are non-critical. If the IPC is unavailable we just
      // keep the last known value (or null).
    } finally {
      inFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    let timer: ReturnType<typeof setTimeout> | null = null

    const stop = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }

    const scheduleNext = (): void => {
      if (!mountedRef.current || !document.hasFocus()) return
      stop()
      const delay = activeRef.current ? ACTIVE_POLL_MS : IDLE_POLL_MS
      timer = setTimeout(() => {
        void refresh().finally(scheduleNext)
      }, delay)
    }

    const start = (): void => {
      stop()
      void refresh().finally(scheduleNext)
    }

    // Einmal beim Mount laden, auch wenn das Fenster noch keinen Fokus hat.
    if (document.hasFocus()) {
      start()
    } else {
      void refresh()
    }

    const onBlur = (): void => stop()
    const onFocus = (): void => start()

    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)

    return () => {
      mountedRef.current = false
      stop()
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  return { metrics, refresh }
}
