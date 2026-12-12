/**
 * Minimaler Parser fuer .eml-Dateien: RFC-822-Header, RFC-2045-MIME
 * (multipart, base64, quoted-printable) und RFC-2047-kodierte Header.
 *
 * Bewusst ohne neue Abhaengigkeit - DoZii bleibt offline und schlank, und die
 * Zielgruppe importiert einzelne Mails, keine Postfaecher. Der Parser wirft
 * nie: ein grob geparster Behoerdenbrief ist immer noch besser als ein
 * fehlgeschlagener Import.
 *
 * Keine Node-APIs ausser Buffer (Base64- und Charset-Dekodierung).
 */

export interface ParsedEmail {
  from: string | null
  to: string | null
  subject: string | null
  date: string | null
  body: string
}

/** Schutz gegen tief verschachtelte oder falsch terminierte multipart-Baeume. */
const MAX_MULTIPART_DEPTH = 4
/** Mehr Teile pro Ebene schaut sich niemand an - reiner Laufzeitschutz. */
const MAX_PARTS_PER_LEVEL = 50
/**
 * Ab wie vielen Ersatzzeichen (U+FFFD) eine UTF-8-Dekodierung als gescheitert
 * gilt. Antwort: ab dem ersten.
 *
 * Eine echte UTF-8-Datei enthaelt praktisch nie ein U+FFFD - das Zeichen
 * entsteht erst beim Dekodieren kaputter Bytes. Mit einer Quote statt einer
 * absoluten Schwelle blieb ein zehnseitiger Behoerdenbrief in Windows-1252
 * mit zwanzig Umlauten unter dem Grenzwert und wurde mit zwanzig zerstoerten
 * Umlauten weitergereicht.
 */
const MAX_REPLACEMENT_CHARS = 0

/**
 * Windows-1252 belegt 0x80-0x9F mit Satzzeichen (Anfuehrungszeichen,
 * Gedankenstrich, Euro). Reines latin1 macht daraus Steuerzeichen, die spaeter
 * die Druckbarkeitspruefung beim Import durchfallen lassen.
 */
const CP1252_HIGH_CODES = [
  0x20ac, -1, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
  0x0152, -1, 0x017d, -1, -1, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc,
  0x2122, 0x0161, 0x203a, 0x0153, -1, 0x017e, 0x0178
]

const LATIN1_CHARSETS = new Set([
  'iso-8859-1',
  'iso8859-1',
  'iso_8859-1',
  'latin1',
  'l1',
  'windows-1252',
  'cp1252',
  'cp-1252',
  'win-1252'
])

const LATIN9_CHARSETS = new Set(['iso-8859-15', 'iso8859-15', 'iso_8859-15', 'latin9', 'l9'])

/** Abweichungen von ISO-8859-15 (Latin-9) gegenueber ISO-8859-1 (insb. 0xA4 = Euro). */
const LATIN9_OVERRIDES: Readonly<Record<number, number>> = {
  0xa4: 0x20ac, // €
  0xa6: 0x0160, // Š
  0xa8: 0x0161, // š
  0xb4: 0x017d, // Ž
  0xb8: 0x017e, // ž
  0xbc: 0x0152, // Œ
  0xbd: 0x0153, // œ
  0xbe: 0x0178 // Ÿ
}

/** Gaengige Entities aus Behoerden- und Geschaeftsmails. */
const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  shy: '',
  euro: '€',
  sect: '§',
  deg: '°',
  copy: '©',
  reg: '®',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  bdquo: '„',
  ldquo: '“',
  rdquo: '”',
  sbquo: '‚',
  lsquo: '‘',
  rsquo: '’',
  laquo: '«',
  raquo: '»',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß'
}

// ============================================================================
// Bytes -> Text
// ============================================================================

function normalizeCharset(charset?: string | null): string | null {
  if (!charset) return null
  const cs = charset
    .trim()
    .toLowerCase()
    .replace(/^["']|["']$/g, '')
  return cs === '' ? null : cs
}

function decodeCp1252(bytes: Uint8Array): string {
  const latin1 = Buffer.from(bytes).toString('latin1')
  // Nur die 32 abweichenden Positionen ersetzen - der Rest ist mit latin1 identisch.
  let out = ''
  let start = 0
  for (let i = 0; i < latin1.length; i++) {
    const code = latin1.charCodeAt(i)
    if (code < 0x80 || code > 0x9f) continue
    const mapped = CP1252_HIGH_CODES[code - 0x80]
    if (mapped === -1) continue
    out += latin1.slice(start, i) + String.fromCharCode(mapped)
    start = i + 1
  }
  return start === 0 ? latin1 : out + latin1.slice(start)
}

function decodeLatin9(bytes: Uint8Array): string {
  const latin1 = Buffer.from(bytes).toString('latin1')
  let out = ''
  let start = 0
  for (let i = 0; i < latin1.length; i++) {
    const code = latin1.charCodeAt(i)
    const mapped = LATIN9_OVERRIDES[code]
    if (mapped === undefined) continue
    out += latin1.slice(start, i) + String.fromCharCode(mapped)
    start = i + 1
  }
  return start === 0 ? latin1 : out + latin1.slice(start)
}

function looksMisdecoded(text: string): boolean {
  let bad = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) {
      bad++
      if (bad > MAX_REPLACEMENT_CHARS) return true
    }
  }
  return false
}

/**
 * Bytes in Text wandeln. Latin1/Windows-1252 und ISO-8859-15 werden exakt
 * dekodiert; andere bekannte Charsets (z.B. windows-1251, iso-8859-2) ueber
 * TextDecoder. Sonst wird UTF-8 versucht und bei Ersatzzeichen auf Windows-1252
 * zurueckgefallen - deutsche Amtspost ist oft falsch deklariert.
 */
export function decodeTextBytes(bytes: Uint8Array, charset?: string | null): string {
  const cs = normalizeCharset(charset)
  if (cs !== null) {
    if (LATIN9_CHARSETS.has(cs)) return decodeLatin9(bytes)
    if (LATIN1_CHARSETS.has(cs)) return decodeCp1252(bytes)
    if (cs !== 'utf-8' && cs !== 'utf8' && cs !== 'us-ascii' && cs !== 'ascii') {
      try {
        return new TextDecoder(cs, { fatal: true }).decode(bytes)
      } catch {
        // Unbekanntes oder nicht strikt passendes Charset -> UTF-8/CP1252-Fallback
      }
    }
  }
  const asUtf8 = Buffer.from(bytes).toString('utf8')
  return looksMisdecoded(asUtf8) ? decodeCp1252(bytes) : asUtf8
}

// ============================================================================
// Transfer-Encodings
// ============================================================================

function base64ToBytes(data: string): Uint8Array {
  // Buffer ignoriert ungueltige Zeichen still - genau das Verhalten, das wir
  // bei kaputten Mails wollen.
  return new Uint8Array(Buffer.from(data.replace(/\s+/g, ''), 'base64'))
}

/**
 * Quoted-Printable nach Bytes. `underscoreAsSpace` gilt nur fuer die
 * Q-Variante in Headern (RFC 2047).
 */
function qpToBytes(
  input: string,
  underscoreAsSpace: boolean,
  rawByteString = false,
  charset?: string | null
): Uint8Array {
  const cs = normalizeCharset(charset)
  const singleByteCharset =
    rawByteString || (cs !== null && (LATIN1_CHARSETS.has(cs) || LATIN9_CHARSETS.has(cs)))
  const out: number[] = []
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '_' && underscoreAsSpace) {
      out.push(0x20)
      continue
    }
    if (ch === '=') {
      // Soft Line Break: '=' am Zeilenende (ggf. mit Leerzeichen davor) faellt weg.
      let j = i + 1
      while (input[j] === ' ' || input[j] === '\t') j++
      if (input[j] === '\n') {
        i = j
        continue
      }
      const hex = input.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16))
        i += 2
        continue
      }
      // Ungueltige Sequenz: '=' bleibt stehen, kommt in kaputten Mails vor.
      out.push(0x3d)
      continue
    }
    const code = input.charCodeAt(i)
    if (code < 128 || (singleByteCharset && code < 256)) {
      out.push(code)
      continue
    }
    // Literale Nicht-ASCII-Zeichen (z.B. ä/ö/ü/§ in einem UTF-8-QP-String) als
    // UTF-8-Bytes kodieren, damit sie neben =C3=XX nicht als kaputtes UTF-8 gelten.
    const utf8 = Buffer.from(ch, 'utf8')
    for (let k = 0; k < utf8.length; k++) out.push(utf8[k])
  }
  return Uint8Array.from(out)
}

// ============================================================================
// Header
// ============================================================================

const ENCODED_WORD_RE = /=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g

/** RFC 2047: `=?UTF-8?B?...?=` / `=?UTF-8?Q?...?=` in Klartext wandeln. */
function decodeEncodedWords(value: string): string {
  if (!value.includes('=?')) return value
  // Whitespace zwischen zwei kodierten Woertern gehoert nicht zum Text.
  const joined = value.replace(/\?=\s+=\?/g, '?==?')
  return joined.replace(ENCODED_WORD_RE, (match, charset: string, enc: string, data: string) => {
    try {
      const bytes =
        enc.toLowerCase() === 'b' ? base64ToBytes(data) : qpToBytes(data, true, false, charset)
      return decodeTextBytes(bytes, charset)
    } catch {
      return match
    }
  })
}

function looksLikeHeaderLine(text: string): boolean {
  return /^[A-Za-z][A-Za-z0-9-]*:/.test(text)
}

/** Gefaltete Zeilen (Fortsetzung mit Leerzeichen/Tab) zusammenfuehren. */
function unfold(headerBlock: string): string[] {
  const lines: string[] = []
  for (const line of headerBlock.split('\n')) {
    if (/^[ \t]/.test(line) && lines.length > 0) {
      lines[lines.length - 1] += ' ' + line.trim()
    } else {
      lines.push(line)
    }
  }
  return lines
}

function parseHeaders(headerBlock: string): Map<string, string> {
  const map = new Map<string, string>()
  if (headerBlock === '') return map
  for (const line of unfold(headerBlock)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    // Erstes Vorkommen gewinnt (Received-Ketten haengen mehrfach dran).
    if (!map.has(name)) map.set(name, line.slice(colon + 1).trim())
  }
  return map
}

function headerValue(
  headers: Map<string, string>,
  name: string,
  rawByteString: boolean
): string | null {
  const raw = headers.get(name)
  if (!raw) return null
  const text = rawByteString ? decodeTextBytes(new Uint8Array(Buffer.from(raw, 'latin1'))) : raw
  return decodeEncodedWords(text).trim() || null
}

interface ContentType {
  type: string
  charset: string | null
  boundary: string | null
}

/** Zerlegt Content-Type-Parameter an ';', aber NICHT innerhalb von Anfuehrungszeichen. */
function splitHeaderParams(value: string): string[] {
  const out: string[] = []
  let start = 0
  let inQuotes = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === '"' && value[i - 1] !== '\\') {
      inQuotes = !inQuotes
    } else if (ch === ';' && !inQuotes) {
      out.push(value.slice(start, i))
      start = i + 1
    }
  }
  out.push(value.slice(start))
  return out
}

function readParam(parts: string[], name: string): string | null {
  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim().toLowerCase() !== name) continue
    return part
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/s, '$1')
  }
  return null
}

function parseContentType(value: string | undefined): ContentType {
  if (!value) return { type: '', charset: null, boundary: null }
  const parts = splitHeaderParams(value)
  const rest = parts.slice(1)
  return {
    type: parts[0].trim().toLowerCase(),
    charset: readParam(rest, 'charset'),
    boundary: readParam(rest, 'boundary')
  }
}

// ============================================================================
// HTML -> Text
// ============================================================================

function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, name: string) => {
    if (name.startsWith('#')) {
      const hex = name[1] === 'x' || name[1] === 'X'
      const code = parseInt(hex ? name.slice(2) : name.slice(1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match
      return String.fromCodePoint(code)
    }
    const named = HTML_ENTITIES[name]
    return named !== undefined ? named : match
  })
}

function collapseBlankLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function htmlToText(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
  const withBreaks = stripped
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/td\s*>/gi, '\t')
    .replace(/<\/?(p|div|tr|li|h[1-6]|blockquote|table|ul|ol)\b[^>]*>/gi, '\n')
    // Nur echte Tags: '<' direkt gefolgt von Buchstabe, '/' oder '!'. Ein
    // nacktes '<' ("a < b", "Preis <5 EUR") verschluckte sonst den Text bis zum
    // naechsten '>'.
    .replace(/<\/?[A-Za-z!][^<>]*>/g, '')
  return collapseBlankLines(decodeEntities(withBreaks))
}

// ============================================================================
// MIME-Struktur
// ============================================================================

interface PartText {
  plain: string | null
  html: string | null
}

const EMPTY_PART: PartText = { plain: null, html: null }

function splitMessage(raw: string): { headerBlock: string; body: string } {
  // Ohne erkennbare erste Header-Zeile ist das kein RFC-822-Kopf, sondern
  // schon Inhalt - sonst wuerde der erste Absatz als Header verschluckt.
  if (!looksLikeHeaderLine(raw)) return { headerBlock: '', body: raw }
  const sep = raw.indexOf('\n\n')
  if (sep === -1) return { headerBlock: raw, body: '' }
  return { headerBlock: raw.slice(0, sep), body: raw.slice(sep + 2) }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function splitParts(body: string, boundary: string): string[] {
  // Zeilenverankerte Trennung: vermeidet Kollisionen zwischen Praefix-Boundaries
  // ("--part" vs. "--part_inner") und zufaelligen Treffern mitten im Text.
  const re = new RegExp(`(?:^|\\n)--${escapeRegExp(boundary)}(--)?[ \\t]*(?=\\n|$)`, 'g')
  const parts: string[] = []
  let contentStart = -1

  for (const match of body.matchAll(re)) {
    const matchIndex = match.index ?? 0
    if (contentStart !== -1) {
      parts.push(body.slice(contentStart, matchIndex))
      if (parts.length >= MAX_PARTS_PER_LEVEL) break
    }
    if (match[1] === '--') {
      contentStart = -1
      break
    }
    const afterMatch = matchIndex + match[0].length
    contentStart = body[afterMatch] === '\n' ? afterMatch + 1 : afterMatch
  }
  if (contentStart !== -1 && parts.length < MAX_PARTS_PER_LEVEL) {
    parts.push(body.slice(contentStart))
  }
  return parts
}

function pickBest(parts: PartText[], isAlternative: boolean): PartText {
  if (isAlternative) {
    let plain: string | null = null
    let html: string | null = null
    for (const part of parts) {
      if (plain === null && part.plain !== null && part.plain.trim() !== '') plain = part.plain
      if (html === null && part.html !== null && part.html.trim() !== '') html = part.html
    }
    return { plain, html }
  }
  // Bei multipart/mixed oder multipart/related: alle Inline-Textteile in
  // Reihenfolge zusammenfuegen (z.B. Apple Mail: Text + Inline-Bild + Text,
  // oder text/plain-Nachricht + text/html-Signatur/Anhangshinweis).
  const chunks: string[] = []
  for (const part of parts) {
    const chosen = part.plain !== null && part.plain.trim() !== '' ? part.plain : part.html
    if (chosen !== null && chosen.trim() !== '') chunks.push(chosen.trim())
  }
  return {
    plain: chunks.length > 0 ? chunks.join('\n\n') : null,
    html: null
  }
}

function decodeBody(
  body: string,
  encoding: string | undefined,
  charset: string | null,
  rawByteString: boolean
): string {
  const enc = (encoding ?? '').trim().toLowerCase()
  if (enc === 'base64') return decodeTextBytes(base64ToBytes(body), charset)
  if (enc === 'quoted-printable') {
    return decodeTextBytes(qpToBytes(body, false, rawByteString, charset), charset)
  }
  // 7bit/8bit/binary: bei Byte-Eingabe jetzt pro MIME-Teil mit eigenem Charset dekodieren.
  if (rawByteString) {
    return decodeTextBytes(new Uint8Array(Buffer.from(body, 'latin1')), charset)
  }
  return body
}

function bodyText(
  headers: Map<string, string>,
  body: string,
  depth: number,
  rawByteString: boolean
): PartText {
  const ct = parseContentType(headers.get('content-type'))

  if (ct.type.startsWith('multipart/')) {
    if (!ct.boundary || depth >= MAX_MULTIPART_DEPTH) return EMPTY_PART
    const isAlternative = ct.type === 'multipart/alternative'
    return pickBest(
      splitParts(body, ct.boundary).map((p) => extractPart(p, depth + 1, rawByteString)),
      isAlternative
    )
  }

  // Nur text/plain (oder fehlender Content-Type) und text/html auswerten;
  // text/calendar, text/xml oder text/css duerfen nicht text/html verdraengen.
  if (ct.type !== '' && ct.type !== 'text/plain' && ct.type !== 'text/html') {
    return EMPTY_PART
  }
  const text = decodeBody(body, headers.get('content-transfer-encoding'), ct.charset, rawByteString)
  if (ct.type === 'text/html') return { plain: null, html: htmlToText(text) }
  return { plain: text, html: null }
}

function extractPart(rawPart: string, depth: number, rawByteString: boolean): PartText {
  const { headerBlock, body } = splitMessage(rawPart)
  const headers = parseHeaders(headerBlock)
  // Anhaenge interessieren nicht - importiert wird der Mailtext.
  if ((headers.get('content-disposition') ?? '').trim().toLowerCase().startsWith('attachment')) {
    return EMPTY_PART
  }
  return bodyText(headers, body, depth, rawByteString)
}

// ============================================================================
// Oeffentliche API
// ============================================================================

function buildHeaderBlock(
  from: string | null,
  to: string | null,
  date: string | null,
  subject: string | null
): string {
  const lines: string[] = []
  if (from) lines.push(`Von: ${from}`)
  if (to) lines.push(`An: ${to}`)
  if (date) lines.push(`Datum: ${date}`)
  if (subject) lines.push(`Betreff: ${subject}`)
  return lines.join('\n')
}

/**
 * Zerlegt eine .eml-Datei (Rohtext oder rohe Bytes). `body` traegt eine
 * kompakte deutsche Kopfzeile (Von/An/Datum/Betreff) vor dem eigentlichen
 * Text, damit das Modell den Kontext hat, ohne die Header separat durchreichen
 * zu muessen.
 */
export function parseEml(raw: string | Uint8Array): ParsedEmail {
  const rawByteString = raw instanceof Uint8Array
  let source: string
  if (rawByteString) {
    if (raw.byteLength === 0) {
      return { from: null, to: null, subject: null, date: null, body: '' }
    }
    // Optionales UTF-8-BOM am Dateianfang abstreifen, sonst beginnt die erste Headerzeile nicht mit [A-Za-z].
    const slice =
      raw.byteLength >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
        ? raw.subarray(3)
        : raw
    source = Buffer.from(slice).toString('latin1')
  } else {
    if (typeof raw !== 'string' || raw.trim() === '') {
      return { from: null, to: null, subject: null, date: null, body: '' }
    }
    source = raw
  }

  const normalized = source.replace(/\r\n?/g, '\n')

  try {
    const { headerBlock, body } = splitMessage(normalized)
    const headers = parseHeaders(headerBlock)
    const from = headerValue(headers, 'from', rawByteString)
    const to = headerValue(headers, 'to', rawByteString)
    const subject = headerValue(headers, 'subject', rawByteString)
    const date = headerValue(headers, 'date', rawByteString)

    const picked = bodyText(headers, body, 0, rawByteString)
    const head = buildHeaderBlock(from, to, date, subject)

    let text = (picked.plain ?? picked.html ?? '').trim()
    // Nichts Brauchbares gefunden: lieber Rohtext zeigen als eine leere Ansicht.
    if (text === '') {
      text = rawByteString
        ? decodeTextBytes(new Uint8Array(Buffer.from(body, 'latin1'))).trim()
        : body.trim()
    }
    if (text === '' && head === '') {
      text = rawByteString
        ? decodeTextBytes(new Uint8Array(Buffer.from(normalized, 'latin1'))).trim()
        : normalized.trim()
    }

    const composed = head === '' ? text : text === '' ? head : `${head}\n\n${text}`
    return { from, to, subject, date, body: composed }
  } catch {
    const fallback = rawByteString
      ? decodeTextBytes(new Uint8Array(Buffer.from(normalized, 'latin1'))).trim()
      : normalized.trim()
    return { from: null, to: null, subject: null, date: null, body: fallback }
  }
}
