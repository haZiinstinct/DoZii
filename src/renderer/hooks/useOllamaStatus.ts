import { useCallback, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

export interface OllamaStatus {
  connected: boolean
  model: string | null
  installed: boolean
  binaryPath: string | null
  starting: boolean
  startError: string | null
  stopping: boolean
  stopError: string | null
}

/*
 * Ein gemeinsamer Poller und Aktions-Store fuer die ganze App. Sidebar,
 * WelcomeWizard und Einstellungen teilen sich denselben Zustand (inkl.
 * starting/stopping) und vermeiden doppelte Polls sowie ueberfluessige
 * Re-Renders bei unveraendertem Status.
 */
const POLL_MS = 30_000
let state: OllamaStatus = {
  connected: false,
  model: null,
  installed: false,
  binaryPath: null,
  starting: false,
  startError: null,
  stopping: false,
  stopError: null
}
const listeners = new Set<() => void>()
let timer: number | undefined
let inflight: Promise<void> | null = null

function emit(patch: Partial<OllamaStatus>): void {
  const next: OllamaStatus = { ...state, ...patch }
  if (
    next.connected === state.connected &&
    next.model === state.model &&
    next.installed === state.installed &&
    next.binaryPath === state.binaryPath &&
    next.starting === state.starting &&
    next.startError === state.startError &&
    next.stopping === state.stopping &&
    next.stopError === state.stopError
  ) {
    return
  }
  state = next
  for (const listener of listeners) listener()
}

async function fetchConnection(): Promise<
  Pick<OllamaStatus, 'connected' | 'model' | 'installed' | 'binaryPath'>
> {
  try {
    const status = await window.api.ollama.getStatus()
    // Installations-Suche (inkl. `where ollama`) ueberspringen, wenn Ollama
    // bereits laeuft und der Installationspfad schon bekannt ist.
    const installation =
      status.connected && state.installed && state.binaryPath
        ? { installed: state.installed, binaryPath: state.binaryPath }
        : await window.api.ollama.detectInstallation()

    // Angezeigt wird das Modell, mit dem die Analyse wirklich laeuft: das
    // gewaehlte, wenn es installiert ist - sonst nimmt die App das erste.
    let model: string | null = null
    if (status.connected) {
      const [models, settings] = await Promise.all([
        window.api.ollama.listModels(),
        window.api.settings.get()
      ])
      const selected = models.find((m) => m.name === settings.selectedModel)
      model = selected?.name ?? models[0]?.name ?? null
    }
    return {
      connected: status.connected,
      model,
      installed: installation.installed,
      binaryPath: installation.binaryPath
    }
  } catch {
    return {
      connected: false,
      model: null,
      installed: state.installed,
      binaryPath: state.binaryPath
    }
  }
}

/** Eine Abfrage fuer alle - laeuft schon eine, warten alle auf dieselbe. */
export function refreshOllamaStatus(): Promise<void> {
  inflight ??= fetchConnection()
    .then((next) => emit(next))
    .finally(() => {
      inflight = null
    })
  return inflight
}

function onVisibilityChange(): void {
  if (!document.hidden) void refreshOllamaStatus()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) {
    void refreshOllamaStatus()
    timer = window.setInterval(() => {
      if (!document.hidden) void refreshOllamaStatus()
    }, POLL_MS)
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }
}

const getSnapshot = (): OllamaStatus => state

export function useOllamaStatus() {
  const { t } = useTranslation()
  const shared = useSyncExternalStore(subscribe, getSnapshot)

  const startOllama = useCallback(async () => {
    if (state.starting) return
    emit({ starting: true, startError: null })
    try {
      const result = await window.api.ollama.start()
      if (result.started) {
        await refreshOllamaStatus()
        emit({ starting: false, startError: null })
      } else {
        emit({ starting: false, startError: result.error ?? t('welcome.startFailed') })
      }
    } catch (err) {
      emit({
        starting: false,
        startError: err instanceof Error ? err.message : t('welcome.startFailed')
      })
    }
  }, [t])

  const stopOllama = useCallback(async () => {
    if (state.stopping) return
    emit({ stopping: true, stopError: null })
    try {
      const result = await window.api.ollama.stop()
      if (result.stopped) {
        await refreshOllamaStatus()
        emit({ stopping: false, stopError: null })
      } else {
        emit({ stopping: false, stopError: result.error ?? t('settings.stopFailed') })
      }
    } catch (err) {
      emit({
        stopping: false,
        stopError: err instanceof Error ? err.message : t('settings.stopFailed')
      })
    }
  }, [t])

  return { ...shared, refresh: refreshOllamaStatus, startOllama, stopOllama }
}
