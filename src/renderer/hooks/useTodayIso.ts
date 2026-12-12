import { useEffect, useState } from 'react'

function localTodayIso(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function msUntilNextMidnight(): number {
  const now = new Date()
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
  return Math.max(1000, next.getTime() - now.getTime())
}

/**
 * Heutiges lokales ISO-Datum (YYYY-MM-DD), das sich um Mitternacht und beim
 * Aufwachen aus dem Ruhezustand automatisch aktualisiert. Verhindert
 * veraltete Frist-Countdowns, wenn DoZii ueber Nacht geoeffnet bleibt.
 */
export function useTodayIso(): string {
  const [today, setToday] = useState<string>(localTodayIso)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null

    const sync = (): void => {
      const current = localTodayIso()
      setToday((prev) => (prev === current ? prev : current))
    }

    const schedule = (): void => {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        sync()
        schedule()
      }, msUntilNextMidnight())
    }

    schedule()
    const onVisibility = (): void => {
      if (!document.hidden) {
        sync()
        schedule()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      if (timer !== null) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  return today
}
