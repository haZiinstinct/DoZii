/**
 * Evidence-Highlighting: bildet ein Zitat des Modells auf Zeichenpositionen im
 * Originaltext ab und zerlegt den Originaltext in Segmente mit jeweils
 * konstanter Menge aktiver Markierungen.
 *
 * Warum nicht einfach `indexOf`: das Modell zitiert selten zeichengenau -
 * Zeilenumbrueche, Silbentrennung am Zeilenende, typografische
 * Anfuehrungszeichen und Gross-/Kleinschreibung weichen ab. Deshalb laufen
 * Originaltext UND Zitat durch dieselbe Normalisierung; eine Index-Map fuehrt
 * den Treffer verlustfrei auf Originalpositionen zurueck.
 *
 * Bewusst KEIN Fuzzy-Matching: die Markierung ist der Beleg fuer den Nutzer -
 * eine falsch markierte Stelle ist schlimmer als eine nicht markierte.
 */

export interface HighlightQuery {
  id: string
  quote: string
  /** Frei belegbar (z.B. 'high' | 'medium' | 'low') - wird nur durchgereicht. */
  severity?: string
}

export interface HighlightSpan {
  id: string
  /** Startindex im ORIGINALTEXT, inklusiv. */
  start: number
  /** Endindex im ORIGINALTEXT, exklusiv. */
  end: number
  severity?: string
}

export interface HighlightSegment {
  text: string
  /** An dieser Stelle aktive Spans; leeres Array = unmarkierter Text. */
  spans: HighlightSpan[]
}

/**
 * Kuerzere Zitate werden ignoriert - "ja" oder "und" trifft irgendwo und
 * markiert Unsinn. Gleiche Schwelle wie `isInDocument` in parse-analysis.
 */
const MIN_QUOTE_CHARS = 4

/** Ab dieser Laenge darf ersatzweise nur der Zitatanfang gesucht werden. */
const PREFIX_FALLBACK_MIN_CHARS = 40

/** Typografische Anfuehrungszeichen, Apostrophe und Gedankenstriche vereinheitlichen. */
const CHAR_REPLACEMENTS: Record<string, string> = {
  '\u201E': '"',
  '\u201C': '"',
  '\u201D': '"',
  '\u201F': '"',
  '\u00AB': '"',
  '\u00BB': '"',
  '\u2033': '"',
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  '\u2039': "'",
  '\u203A': "'",
  '\u02BC': "'",
  '\u2032': "'",
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-'
}

const UMLAUT_FOLD: Record<string, string> = {
  ä: 'ae',
  ö: 'oe',
  ü: 'ue',
  ß: 'ss'
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x00a0 ||
    code === 0xfeff ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  )
}

interface NormalizedText {
  text: string
  /** map[i] = Index, an dem text[i] im Originaltext beginnt. */
  map: number[]
}

/**
 * Prueft, ob an `hyphenIndex` eine echte Silbentrennung am Zeilenende steht:
 * Buchstabe vor dem Bindestrich, danach optional Leerzeichen/Tabs, genau EIN
 * Zeilenumbruch (keine Leerzeile) und ein Kleinbuchstabe auf der Folgezeile.
 * Dadurch werden "Widerspruchs- \nund Klagefrist", "E-Mail-\nAdresse" und
 * "Ende -\n\nAbsatz" nicht beschaedigt.
 */
function findHyphenLineBreakEnd(input: string, hyphenIndex: number): number {
  if (hyphenIndex === 0) return -1
  const prev = input[hyphenIndex - 1]
  if (!/\p{L}/u.test(prev)) return -1

  let i = hyphenIndex + 1
  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++
  if (i >= input.length) return -1

  if (input[i] === '\r') {
    i++
    if (input[i] === '\n') i++
  } else if (input[i] === '\n') {
    i++
  } else {
    return -1
  }

  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++
  if (i >= input.length || input[i] === '\n' || input[i] === '\r') return -1
  // Nur Kleinbuchstabe auf der Folgezeile -> echte Silbentrennung ("Ver-\ntrag").
  if (!/\p{Ll}/u.test(input[i])) return -1
  return i
}

/**
 * Ein einziger Durchlauf, der gleichzeitig normalisiert und die Index-Map
 * aufbaut. Optional mit Umlaut-Faltung (`foldUmlauts: true`) als Fallback fuer
 * ASCII-Zitate kleiner Modelle ("koennen" -> "können").
 */
function normalizeWithMap(input: string, foldUmlauts = false): NormalizedText {
  const chars: string[] = []
  const map: number[] = []

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const code = ch.charCodeAt(0)

    // Weicher Trennstrich verschwindet spurlos.
    if (code === 0x00ad) continue

    // Silbentrennung am Zeilenende ("Ver-\ntrag" -> "vertrag")
    if (ch === '-' || ch === '\u2010') {
      const nextWordStart = findHyphenLineBreakEnd(input, i)
      if (nextWordStart !== -1) {
        i = nextWordStart - 1
        continue
      }
    }

    if (isWhitespaceCode(code)) {
      chars.push(' ')
      map.push(i)
      let j = i + 1
      while (j < input.length && isWhitespaceCode(input.charCodeAt(j))) j++
      i = j - 1
      continue
    }

    const replacement = CHAR_REPLACEMENTS[ch]
    if (replacement !== undefined) {
      chars.push(replacement)
      map.push(i)
      continue
    }

    const lower = ch.toLowerCase()
    for (let k = 0; k < lower.length; k++) {
      const lc = lower[k]
      const folded = foldUmlauts ? UMLAUT_FOLD[lc] : undefined
      if (folded) {
        for (let f = 0; f < folded.length; f++) {
          chars.push(folded[f])
          map.push(i)
        }
      } else {
        chars.push(lc)
        map.push(i)
      }
    }
  }

  return { text: chars.join(''), map }
}

/**
 * Sucht ein Zitat im bereits normalisierten Dokument. Ausgelagert, damit
 * `buildHighlightSegments` die Normalisierung nur einmal bezahlt.
 */
function findInNormalized(
  normalized: NormalizedText,
  quote: string,
  foldUmlauts = false
): { start: number; end: number } | null {
  const needle = normalizeWithMap(quote, foldUmlauts).text.trim()
  if (needle.length < MIN_QUOTE_CHARS) return null

  let at = normalized.text.indexOf(needle)
  let length = needle.length

  // Einziges Zugestaendnis an ungenaue Zitate: bei langen Zitaten reicht der
  // Anfang. Modelle kuerzen das Ende gern mit "..." oder haengen eine
  // Erlaeuterung an - der Anfang stimmt dagegen fast immer.
  if (at === -1 && needle.length > PREFIX_FALLBACK_MIN_CHARS) {
    const prefix = needle.slice(0, PREFIX_FALLBACK_MIN_CHARS).trimEnd()
    if (prefix.length >= MIN_QUOTE_CHARS) {
      at = normalized.text.indexOf(prefix)
      length = prefix.length
    }
  }

  if (at === -1) return null

  // `indexOf` liefert das erste Vorkommen - bei mehrfach identischem Zitat
  // gewinnt damit die fruehste Stelle.
  return { start: normalized.map[at], end: normalized.map[at + length - 1] + 1 }
}

/**
 * Position eines Zitats im Originaltext oder null, wenn es dort nicht steht.
 * Fuer Einzelabfragen gedacht; bei mehreren Zitaten `buildHighlightSegments`
 * nutzen (normalisiert nur einmal).
 */
export function findQuoteRange(
  documentText: string,
  quote: string
): { start: number; end: number } | null {
  if (documentText.length === 0 || quote.length === 0) return null
  return (
    findInNormalized(normalizeWithMap(documentText, false), quote, false) ??
    findInNormalized(normalizeWithMap(documentText, true), quote, true)
  )
}

/**
 * Zerlegt den Originaltext in aufeinanderfolgende Segmente. Innerhalb eines
 * Segments ist die Menge aktiver Spans konstant, damit sich ueberlappende
 * Zitate korrekt schachteln lassen. Aneinandergehaengt ergeben die Segmente
 * wieder exakt den Originaltext.
 */
export function buildHighlightSegments(
  documentText: string,
  queries: HighlightQuery[]
): HighlightSegment[] {
  if (documentText.length === 0) return []
  if (queries.length === 0) return [{ text: documentText, spans: [] }]

  // Nur EINE Normalisierung pro Aufruf; Umlaut-Faltung lazy erst bei Miss.
  const normalized = normalizeWithMap(documentText, false)
  let foldedNormalized: NormalizedText | null = null

  const spans: HighlightSpan[] = []
  for (const query of queries) {
    let range = findInNormalized(normalized, query.quote, false)
    if (!range) {
      foldedNormalized ??= normalizeWithMap(documentText, true)
      range = findInNormalized(foldedNormalized, query.quote, true)
    }
    if (!range) continue
    spans.push({ id: query.id, start: range.start, end: range.end, severity: query.severity })
  }

  if (spans.length === 0) return [{ text: documentText, spans: [] }]

  // Einmal vorab sortieren statt in jeder Segment-Iteration mit localeCompare -> O(S log S).
  spans.sort(
    (a, b) => a.start - b.start || b.end - a.end || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )

  // Zwischen zwei benachbarten Span-Grenzen aendert sich die Menge aktiver
  // Spans nicht - genau das sind die Segmentgrenzen.
  const boundaries = new Set<number>([0, documentText.length])
  for (const span of spans) {
    boundaries.add(span.start)
    boundaries.add(span.end)
  }
  const sorted = [...boundaries].sort((a, b) => a - b)

  const segments: HighlightSegment[] = []
  for (let i = 0; i < sorted.length - 1; i++) {
    const from = sorted[i]
    const to = sorted[i + 1]
    const active = spans.filter((span) => span.start <= from && span.end >= to)
    segments.push({ text: documentText.slice(from, to), spans: active })
  }

  return segments
}
