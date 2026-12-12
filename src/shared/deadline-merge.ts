/**
 * Zusammenfuehrung der Fristanker aus Regelwerk (Fristen-Radar) und Modell.
 * Eigene Datei ohne Electron-Abhaengigkeit, damit die Eval denselben Weg
 * misst wie die App.
 */

import { addPeriod } from './deadline-calc'
import { isValidIsoDate } from './german-holidays'
import { parseGermanDate } from './fristen-radar'
import type { DeadlineAnchor } from './types'

/**
 * Fuehrt die Anker aus dem Regelwerk und die aus dem Modell zusammen.
 *
 * Das Regelwerk hat je Fristart Vorrang. Ausnahme: liegt das Bezugsdatum des
 * Regel-Ankers mehr als zwei Jahre zurueck und hat das Modell fuer dieselbe
 * Fristart ein spaeteres, im Dokument belegtes Datum, gewinnt das Modell.
 */
export function mergeAnchors(
  fromRules: DeadlineAnchor[],
  fromModel: DeadlineAnchor[],
  today?: string,
  documentText?: string
): DeadlineAnchor[] {
  const validToday = today && isValidIsoDate(today) ? today : null
  const staleBefore = validToday ? addPeriod(validToday, -24, 'month') : null
  const rules = fromRules.map((rule) => {
    if (!staleBefore || !validToday || rule.explicitDueDateIso || !rule.startDateIso) return rule
    if (rule.startDateIso >= staleBefore) return rule
    const newer = fromModel.find(
      (m) =>
        m.kind === rule.kind &&
        m.startDateIso !== null &&
        m.startDateIso > rule.startDateIso! &&
        m.startDateIso <= validToday &&
        startDateIsBacked(m, documentText)
    )
    return newer ?? rule
  })
  const covered = new Set(rules.map((a) => a.kind))
  return [...rules, ...fromModel.filter((a) => !covered.has(a.kind))]
}

function normalizeForBackcheck(v: string): string {
  return v
    .toLowerCase()
    .replace(/\u00e4/g, 'ae')
    .replace(/\u00f6/g, 'oe')
    .replace(/\u00fc/g, 'ue')
    .replace(/\u00df/g, 'ss')
    .replace(/[\u201e\u201c\u201d\u00ab\u00bb]/g, '"')
    .replace(/[\u201a\u2018\u2019]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

function quoteContainsIsoDate(quote: string, targetIso: string): boolean {
  if (quote.includes(targetIso)) return true
  const german = parseGermanDate(quote)
  if (german === targetIso) return true
  // Auch mehrere Daten im selben Zitat oder DD.MM.YY abdecken:
  const numericMatches = quote.matchAll(/\b(\d{1,2})[./](\d{1,2})[./](\d{2}|\d{4})\b/g)
  for (const m of numericMatches) {
    const rawYear = m[3]
    const year =
      rawYear.length === 2
        ? Number(rawYear) <= 69
          ? 2000 + Number(rawYear)
          : 1900 + Number(rawYear)
        : Number(rawYear)
    const iso = `${String(year).padStart(4, '0')}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[1])).padStart(2, '0')}`
    if (iso === targetIso) return true
  }
  return false
}

/**
 * Das Startdatum eines Modell-Ankers ist nur belegt, wenn sein Zitat woertlich
 * im Dokument steht UND genau dieses Datum enthaelt.
 */
function startDateIsBacked(anchor: DeadlineAnchor, documentText?: string): boolean {
  const quote = anchor.startDateQuote
  if (!documentText || !quote || !anchor.startDateIso) return false
  if (!normalizeForBackcheck(documentText).includes(normalizeForBackcheck(quote))) return false
  return quoteContainsIsoDate(quote, anchor.startDateIso)
}
