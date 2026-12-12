import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { AppSettings } from '@shared/types'
import { logRejection } from '@/lib/log-rejection'

/**
 * Die Einstellungen einmal fuer den ganzen Renderer.
 *
 * Ein monotoner Sequenzzaehler verhindert, dass zwei schnelle Umschaltungen
 * (z.B. Schriftgroesse + Kontrast) sich bei ausser-Reihe eintreffenden
 * IPC-Antworten gegenseitig ueberschreiben.
 */

interface SettingsContextValue {
  /** null = wird noch geladen. */
  settings: AppSettings | null
  /** Einstellungen nicht lesbar - die App laeuft mit Defaults weiter. */
  loadFailed: boolean
  update: (partial: Partial<AppSettings>) => Promise<AppSettings | null>
  reload: () => Promise<void>
}

const SettingsContext = createContext<SettingsContextValue | null>(null)

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const seqRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    const seq = ++seqRef.current
    window.api.settings
      .get()
      .then((loaded) => {
        if (!cancelled && seqRef.current === seq) setSettings(loaded)
      })
      .catch((err) => {
        logRejection('SettingsProvider', 'settings.get')(err)
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const update = useCallback(async (partial: Partial<AppSettings>) => {
    const seq = ++seqRef.current
    setSettings((current) => (current ? { ...current, ...partial } : current))
    try {
      const next = await window.api.settings.update(partial)
      if (seqRef.current === seq) setSettings(next)
      return next
    } catch (err) {
      logRejection('SettingsProvider', 'settings.update')(err)
      // Zuruecknehmen: den tatsaechlich gespeicherten Stand neu laden (nur wenn kein neuerer Update lief).
      if (seqRef.current === seq) {
        window.api.settings
          .get()
          .then((loaded) => {
            if (seqRef.current === seq) setSettings(loaded)
          })
          .catch(logRejection('SettingsProvider', 'settings.get nach Fehler'))
      }
      return null
    }
  }, [])

  const reload = useCallback(async () => {
    const seq = ++seqRef.current
    try {
      const loaded = await window.api.settings.get()
      if (seqRef.current === seq) setSettings(loaded)
    } catch (err) {
      logRejection('SettingsProvider', 'settings.get (reload)')(err)
    }
  }, [])

  const value = useMemo(
    () => ({ settings, loadFailed, update, reload }),
    [settings, loadFailed, update, reload]
  )
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>
}

export function useSettings(): SettingsContextValue {
  const context = useContext(SettingsContext)
  if (!context) throw new Error('useSettings ausserhalb von SettingsProvider')
  return context
}
