import Store from 'electron-store'
import { DEFAULT_SETTINGS, type AppSettings, type FontScale, type ThemeMode } from '@shared/types'
import { LANGUAGE_CODES } from '@shared/languages'
import { isValidModelName } from '../ipc/_validators'
import { logger } from './logger.service'

// electron-store v10 is ESM-only; we need the default export
type StoreSchema = { settings: AppSettings }

let store: Store<StoreSchema> | null = null
/** Gecachte, bereinigte Einstellungen - spart Disk-Read + JSON.parse bei jedem Metrics-Poll. */
let cachedSettings: AppSettings | null = null

function cloneSettings(s: AppSettings): AppSettings {
  return { ...s, ocrLanguages: [...s.ocrLanguages] }
}

function getStore(): Store<StoreSchema> {
  if (!store) {
    store = new Store<StoreSchema>({
      name: 'dozii-settings',
      defaults: { settings: cloneSettings(DEFAULT_SETTINGS) }
    })
    logger.info('settings.service', 'Settings store initialized')
  }
  return store
}

const THEMES: ThemeMode[] = ['dark', 'light', 'system']
const LANGUAGES: AppSettings['language'][] = LANGUAGE_CODES
const OCR_QUALITIES: AppSettings['ocrQuality'][] = ['fast', 'balanced', 'best']
const FONT_SCALES: FontScale[] = ['normal', 'large', 'xlarge']

/** Gebundelte Tesseract-Sprachdaten (resources/tesseract). Mehr gibt es offline nicht. */
export const AVAILABLE_OCR_LANGUAGES = ['deu', 'eng'] as const

/**
 * Hosts, die als "der eigene Rechner" gelten. Alles andere ist ein fremder
 * Server - und dorthin gehen die Dokumente nicht.
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * Akzeptiert nur http(s)-URLs auf den eigenen Rechner (ohne Zugangsdaten,
 * Query, Fragment oder Pfad).
 *
 * Das Kernversprechen der App ist, dass Dokumente den Rechner nicht verlassen.
 * Eine frei setzbare Adresse haette genau das ausgehebelt: wer (versehentlich
 * oder durch eine manipulierte Einstellungsdatei) einen fremden Host eintraegt,
 * schickt jeden Bescheid und jedes Arbeitszeugnis dorthin - ohne dass die
 * Oberflaeche es sagt. Ollama auf einem anderen Rechner im Heimnetz ist ein
 * nachvollziehbarer Wunsch, aber er gehoert bewusst entschieden und nicht in
 * ein Textfeld, das auch ein Tippfehler treffen kann.
 */
export function isValidOllamaUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    if (url.username || url.password || url.search || url.hash) return false
    if (url.pathname !== '/' && url.pathname !== '') return false
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Validiert geladene Settings feldweise gegen erwartete Typen/Enums. Korrupte
 * oder veraltete Werte (z.B. theme:'invalid' aus einer manuell editierten oder
 * beschaedigten dozii-settings.json) fallen auf den Default zurueck, statt
 * ungueltige Werte in die UI zu reichen.
 */
export function sanitizeSettings(raw: unknown): AppSettings {
  const { settings, invalidKeys } = checkSettings(raw)
  if (invalidKeys.length > 0) {
    logger.warn('settings.service', 'Korrupte Settings-Felder auf Default zurueckgesetzt')
  }
  return settings
}

/** Wie sanitizeSettings, meldet die ungueltigen Felder aber zurueck statt zu loggen. */
function checkSettings(raw: unknown): {
  settings: AppSettings
  invalidKeys: (keyof AppSettings)[]
} {
  if (!raw || typeof raw !== 'object') {
    return { settings: cloneSettings(DEFAULT_SETTINGS), invalidKeys: [] }
  }
  const r = raw as Record<string, unknown>
  const invalidKeys: (keyof AppSettings)[] = []

  /**
   * Ein FEHLENDES Feld ist kein Schaden, sondern der Normalfall nach einem
   * Update, das neue Einstellungen mitbringt - dafuer gibt es den Default.
   * Gewarnt wird nur, wenn ein Feld da ist und nicht stimmt.
   *
   * Ohne diese Unterscheidung meldete die App nach dem Update auf v1.3.0 bei
   * JEDEM Lesen der Einstellungen "Korrupte Settings-Felder" - also alle paar
   * Sekunden, weil die Systemanzeige sie pollt.
   */
  const pick = <K extends keyof AppSettings>(key: K, valid: boolean, value: AppSettings[K]) => {
    if (valid) return value
    if (r[key] !== undefined) invalidKeys.push(key)
    return DEFAULT_SETTINGS[key]
  }

  const result: AppSettings = {
    ollamaUrl: pick(
      'ollamaUrl',
      isValidOllamaUrl(r.ollamaUrl),
      typeof r.ollamaUrl === 'string' ? r.ollamaUrl.replace(/\/+$/, '') : DEFAULT_SETTINGS.ollamaUrl
    ),
    selectedModel: pick(
      'selectedModel',
      r.selectedModel === '' || isValidModelName(r.selectedModel),
      r.selectedModel as string
    ),
    language: pick(
      'language',
      LANGUAGES.includes(r.language as AppSettings['language']),
      r.language as AppSettings['language']
    ),
    theme: pick('theme', THEMES.includes(r.theme as ThemeMode), r.theme as ThemeMode),
    ocrLanguages: pick(
      'ocrLanguages',
      Array.isArray(r.ocrLanguages) &&
        r.ocrLanguages.length > 0 &&
        r.ocrLanguages.every(
          (l) => typeof l === 'string' && (AVAILABLE_OCR_LANGUAGES as readonly string[]).includes(l)
        ),
      r.ocrLanguages as string[]
    ),
    ocrQuality: pick(
      'ocrQuality',
      OCR_QUALITIES.includes(r.ocrQuality as AppSettings['ocrQuality']),
      r.ocrQuality as AppSettings['ocrQuality']
    ),
    firstLaunchDone: pick(
      'firstLaunchDone',
      typeof r.firstLaunchDone === 'boolean',
      r.firstLaunchDone as boolean
    ),
    autoUpdateCheck: pick(
      'autoUpdateCheck',
      typeof r.autoUpdateCheck === 'boolean',
      r.autoUpdateCheck as boolean
    ),
    autoAnalyze: pick('autoAnalyze', typeof r.autoAnalyze === 'boolean', r.autoAnalyze as boolean),
    fontScale: pick(
      'fontScale',
      FONT_SCALES.includes(r.fontScale as FontScale),
      r.fontScale as FontScale
    ),
    highContrast: pick(
      'highContrast',
      typeof r.highContrast === 'boolean',
      r.highContrast as boolean
    ),
    redactOnExport: pick(
      'redactOnExport',
      typeof r.redactOnExport === 'boolean',
      r.redactOnExport as boolean
    ),
    autoContextWindow: pick(
      'autoContextWindow',
      typeof r.autoContextWindow === 'boolean',
      r.autoContextWindow as boolean
    )
  }

  return { settings: result, invalidKeys }
}

export function getSettings(): AppSettings {
  if (!cachedSettings) {
    cachedSettings = sanitizeSettings(getStore().get('settings'))
  }
  return cloneSettings(cachedSettings)
}

/**
 * Hat dieser Rechner DoZii schon einmal benutzt?
 *
 * Der Willkommens-Assistent war bis 1.3.3 nicht erreichbar - niemand hat ihn
 * je abgeschlossen, also steht bei ALLEN bisherigen Nutzern
 * firstLaunchDone: false. Ohne diese Pruefung wuerde das Update sie alle
 * durch ein Onboarding schicken, das sie nicht brauchen.
 *
 * Als Beleg fuer "schon benutzt" dient eine gespeicherte Einstellungsdatei,
 * die bereits einen Modellnamen enthaelt: den setzt die App beim ersten
 * echten Gebrauch.
 */
export function markExistingInstallAsOnboarded(): void {
  const raw = getStore().get('settings') as Partial<AppSettings> | undefined
  if (!raw || typeof raw !== 'object') return
  if (raw.firstLaunchDone === true) return
  const looksUsed = typeof raw.selectedModel === 'string' && raw.selectedModel.length > 0
  if (!looksUsed) return
  updateSettings({ firstLaunchDone: true })
  logger.info('settings.service', 'Bestehende Installation erkannt - Assistent uebersprungen')
}

/**
 * Uebernimmt nur gueltige Werte. Ein ungueltiger Wert (z.B. eine fremde
 * ollamaUrl ueber die DevTools) wird verworfen, der bisherige bleibt - so
 * landet nichts in der Datei, was getSettings danach bei jedem Lesen
 * reparieren und anmahnen muesste.
 */
export function updateSettings(partial: Partial<AppSettings>): AppSettings {
  const current = getSettings()
  const { settings: next, invalidKeys } = checkSettings({ ...current, ...partial })
  for (const key of invalidKeys) {
    ;(next as Record<keyof AppSettings, unknown>)[key] = current[key]
  }
  if (invalidKeys.length > 0) {
    logger.warn('settings.service', 'Ungueltige Einstellungen verworfen', { keys: invalidKeys })
  }
  getStore().set('settings', next)
  cachedSettings = cloneSettings(next)
  logger.info('settings.service', 'Settings updated', { keys: Object.keys(partial) })
  return cloneSettings(next)
}

export function resetSettings(): AppSettings {
  const defaults = cloneSettings(DEFAULT_SETTINGS)
  getStore().set('settings', defaults)
  cachedSettings = cloneSettings(defaults)
  logger.info('settings.service', 'Settings reset to defaults')
  return cloneSettings(defaults)
}
