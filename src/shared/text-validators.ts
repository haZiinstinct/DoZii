/**
 * Gemeinsame Druckbarkeits-Heuristik fuer Main (Import-Validierung) und
 * Renderer (defensiver Re-Check fuer Altbestand). Vorher dupliziert als
 * checkPrintability (Main) und isLikelyGarbled (Renderer) - die
 * Zeichenklassifizierung lief getrennt und konnte auseinanderdriften.
 *
 * Keine Node-/DOM-APIs -> in beiden Prozessen nutzbar.
 */

export const PRINTABLE_RATIO_MIN = 0.8
export const CONTROL_RATIO_MAX = 0.05

export interface PrintabilityRatios {
  printableRatio: number
  controlRatio: number
}

/** Unicode-Druckbarkeit fuer alle Schriftsysteme (Latein, Kyrillisch, Arabisch, CJK, ...). */
const UNICODE_PRINTABLE_RE = /^[\p{L}\p{N}\p{M}\p{P}\p{S}\p{Z}]$/u

function isPrivateUseCodePoint(cp: number): boolean {
  return (
    (cp >= 0xe000 && cp <= 0xf8ff) ||
    (cp >= 0xf0000 && cp <= 0xffffd) ||
    (cp >= 0x100000 && cp <= 0x10fffd)
  )
}

/**
 * Klassifiziert Zeichen und liefert die Anteile druckbarer bzw. Steuerzeichen.
 * Unterstuetzt alle Schriftsysteme (DE, EN, ES, FR, PT, RU, AR, JA, ZH, PL, TR, UK)
 * und erkennt weiterhin Binaermuell, Steuerzeichen, Ersatzzeichen (U+FFFD) und
 * kaputte PDF-Font-Encodings (Private Use Area).
 */
export function computePrintability(text: string): PrintabilityRatios {
  if (text.length === 0) return { printableRatio: 0, controlRatio: 0 }

  let total = 0
  let printable = 0
  let control = 0

  for (const ch of text) {
    total++
    const cp = ch.codePointAt(0) ?? 0

    // Fast-Path fuer ASCII + haeufige Whitespace-Zeichen
    if (cp === 9 || cp === 10 || cp === 13 || (cp >= 32 && cp <= 126)) {
      printable++
      continue
    }
    // Steuerzeichen: C0 (0..31 ausser \t\n\r), DEL (127), C1 (128..159)
    if (cp < 32 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      control++
      continue
    }
    // Ersatzzeichen (kaputte Dekodierung) & Private Use Area (kaputte PDF-Fonts) -> nicht druckbar
    if (cp === 0xfffd || isPrivateUseCodePoint(cp)) {
      continue
    }
    // Latin-1 druckbar (160..255) als Fast-Path ohne Regex
    if (cp >= 0xa0 && cp <= 0xff) {
      printable++
      continue
    }
    // BiDi-/Format-Steuerzeichen in Arabisch/Hebraeisch/CJK (ZWNJ, ZWJ, LRM, RLM, BOM) zaehlen neutral/druckbar
    if (cp === 0x200c || cp === 0x200d || cp === 0x200e || cp === 0x200f || cp === 0xfeff) {
      printable++
      continue
    }
    if (UNICODE_PRINTABLE_RE.test(ch)) {
      printable++
    }
  }

  return { printableRatio: printable / total, controlRatio: control / total }
}

export interface PrintabilityCheck extends PrintabilityRatios {
  ok: boolean
  reason?: string
}

/**
 * Vollstaendige Pruefung mit Begruendung - im Main-Prozess beim Import.
 * Liest den GESAMTEN Text (Import laeuft ohnehin einmalig).
 */
export function checkPrintability(text: string): PrintabilityCheck {
  if (text.length === 0) {
    return { printableRatio: 0, controlRatio: 0, ok: false, reason: 'Text ist leer' }
  }
  const { printableRatio, controlRatio } = computePrintability(text)
  if (controlRatio > CONTROL_RATIO_MAX) {
    return {
      printableRatio,
      controlRatio,
      ok: false,
      reason: `Zu viele Steuerzeichen (${Math.round(controlRatio * 100)}%) - Text ist wahrscheinlich binär/beschädigt`
    }
  }
  if (printableRatio < PRINTABLE_RATIO_MIN) {
    return {
      printableRatio,
      controlRatio,
      ok: false,
      reason: `Nur ${Math.round(printableRatio * 100)}% druckbare Zeichen - Datei ist möglicherweise ein gescanntes Bild, beschädigt oder in einem unbekannten Encoding`
    }
  }
  return { printableRatio, controlRatio, ok: true }
}

/**
 * Schnelle Heuristik fuer den Renderer (defensiver Banner bei Altbestand).
 * Nutzt eine Stichprobe vom Anfang - die Extraktionsqualitaet ist statistisch
 * repraesentativ ueber das Dokument; spart Arbeit bei sehr langen Texten.
 */
export function isLikelyGarbled(text: string, sampleSize = 5000): boolean {
  if (text.length === 0) return false
  const sample = text.length > sampleSize ? text.slice(0, sampleSize) : text
  const { printableRatio, controlRatio } = computePrintability(sample)
  return printableRatio < PRINTABLE_RATIO_MIN || controlRatio > CONTROL_RATIO_MAX
}
