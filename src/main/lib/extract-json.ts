import { stripThinking } from '@shared/strip-thinking'
import { findJson, parseJsonLenient } from '@shared/json-blocks'

/**
 * Extrahiert ein JSON-Objekt aus einer Modell-Antwort (inkl. Denkblock-Bereinigung
 * und Trailing-Comma-Toleranz). Nutzt @shared/json-blocks als gemeinsame Basis.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = stripThinking(raw).trim()
  if (!trimmed) return null

  const direct = parseJsonLenient(trimmed)
  if (direct) return direct

  return findJson<Record<string, unknown>>(trimmed, () => true)
}
