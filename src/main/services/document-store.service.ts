import { app } from 'electron'
import { randomUUID } from 'crypto'
import { join, extname, basename } from 'path'
import { copyFile, mkdir, stat, unlink, writeFile } from 'fs/promises'
import { eq, desc, or, sql } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { isInsideDir } from '../lib/path-inside'
import { extractPdf } from './pdf-extractor.service'
import { extractDocx } from './docx-extractor.service'
import { extractXlsx } from './xlsx-extractor.service'
import { recognizeImage } from './ocr.service'
import { ocrPdf } from './pdf-ocr.service'
import { extractEml, extractPlainText } from './text-extractor.service'
import { getSettings } from './settings.service'
import { logger } from './logger.service'
import { MAX_SEARCH_RESULTS, MAX_TEXT_IMPORT_CHARS, SNIPPET_CHARS } from '../config/constants'
import {
  SUPPORTED_EXTENSION_SET,
  LEGACY_OFFICE_HINTS,
  getMimeType,
  isEmailExtension,
  isImageExtension,
  isPlainTextExtension
} from '@shared/file-types'
import { checkPrintability } from '@shared/text-validators'
import { detectScannedPages, detectScannedPdf } from '@shared/scan-detect'
import { escapeLikePattern, LIKE_ESCAPE_CHAR } from '@shared/like-pattern'
import type { DocumentSummary, DoziiDocument } from '@shared/types'

function getDocumentsDir(): string {
  return join(app.getPath('userData'), 'documents')
}

const MAX_FILE_SIZE_BYTES = 200 * 1024 * 1024 // 200 MB

const GERMAN_WORDS = new Set([
  'und',
  'der',
  'die',
  'das',
  'ist',
  'ein',
  'eine',
  'nicht',
  'mit',
  'auf',
  'den',
  'dem',
  'sich',
  'von',
  'zu',
  'fuer', // ASCII-Schreibweise absichtlich: erkennt umlaut-frei extrahierte Dokumente
  'für',
  'haben',
  'werden',
  'hat',
  'war',
  'bei',
  'herr',
  'frau',
  'sehr',
  'geehrte'
])

function detectLanguage(text: string): string {
  const sample = text.slice(0, 5000).toLowerCase()
  const words = sample.split(/[\s.,;:!?()[\]"'„“‚‘«»\-–—/]+/).filter(Boolean)
  let germanCount = 0
  for (const w of words) {
    if (GERMAN_WORDS.has(w)) germanCount++
  }
  const ratio = germanCount / Math.max(words.length, 1)
  return ratio > 0.02 ? 'de' : 'en'
}

function capExtractedText(
  text: string,
  existingWarning: string | null
): { text: string; warning: string | null } {
  if (text.length <= MAX_TEXT_IMPORT_CHARS) {
    return { text, warning: existingWarning }
  }
  const clipNote = `Text wurde bei ${MAX_TEXT_IMPORT_CHARS.toLocaleString('de-DE')} Zeichen gekürzt, da das Dokument sehr umfangreich ist.`
  return {
    text: text.slice(0, MAX_TEXT_IMPORT_CHARS).trimEnd(),
    warning: existingWarning ? `${existingWarning} ${clipNote}` : clipNote
  }
}

/**
 * SQLite kennt kein boolean - `ocr_used` liegt als 0/1 vor. Der Mapper ist die
 * einzige Stelle, an der das umgerechnet wird, damit die Domaenentypen sauber
 * bleiben.
 */
type DocumentRow = typeof schema.documents.$inferSelect

function rowToDocument(row: DocumentRow): DoziiDocument {
  return { ...row, ocrUsed: row.ocrUsed === 1 }
}

/**
 * Fortschritt der Texterkennung. 40 Seiten OCR dauern Minuten - ohne Rueckmeldung
 * wirkt der Import wie ein Haenger.
 */
export type OcrProgress = (page: number, total: number) => void

interface ExtractionResult {
  text: string
  pageCount: number | null
  /** true, wenn der Text per Texterkennung entstanden ist (Scan/Foto). */
  ocrUsed: boolean
  /** Hinweis, wenn nicht alle Seiten gelesen werden konnten. */
  ocrWarning?: string
}

/**
 * Gescannte PDFs waren bisher der haeufigste Totalausfall: `extractPdf` liest
 * nur die Textebene, und ein eingescannter Bescheid hat keine. Ergebnis war
 * ein leeres Dokument und die Fehlermeldung "keine Textinhalte". Jetzt wird
 * erkannt, dass es ein Scan ist, und die Seiten werden per OCR nachgezogen.
 */
async function extractPdfWithOcrFallback(
  destPath: string,
  onProgress?: OcrProgress
): Promise<ExtractionResult> {
  const settings = getSettings()
  let text = ''
  let pageCount: number | null = null
  let pages: string[] = []

  try {
    const result = await extractPdf(destPath)
    text = result.text
    pageCount = result.pageCount
    pages = result.pages
  } catch (err) {
    // Passwortschutz und kaputte Dateien sind echte Fehler - durchreichen.
    // Alles andere kann ein PDF sein, dessen Textebene pdf.js nicht mag; dann
    // lohnt der OCR-Versuch trotzdem.
    const message = err instanceof Error ? err.message : String(err)
    if (/passwort|password|beschädigt|kein gültiges/i.test(message)) throw err
    logger.warn('document-store', 'PDF-Textextraktion fehlgeschlagen, versuche OCR', {
      error: message
    })
  }

  const verdict = detectScannedPdf(text, pageCount)

  // Gemischte Dokumente: ein Vertrag mit 18 Textseiten und 2 eingescannten
  // Anlagen liegt im Durchschnitt weit ueber der Schwelle - die beiden Anlagen
  // blieben sonst leer, ohne dass es jemand merkt. Deshalb wird jede Seite
  // einzeln beurteilt und nur die betroffenen werden nachgezogen.
  const scannedPages = pages.length > 1 ? detectScannedPages(pages) : []
  const partialScan =
    !verdict.isScanned && scannedPages.length > 0 && scannedPages.length < pages.length

  if (partialScan) {
    logger.info('document-store', 'Einzelne Scanseiten erkannt', {
      scanseiten: scannedPages.length,
      seiten: pages.length
    })
    const ocr = await ocrPdf(
      destPath,
      settings.ocrLanguages,
      settings.ocrQuality,
      onProgress,
      scannedPages
    )
    if (ocr.textByPage.size === 0) {
      return { text, pageCount, ocrUsed: false, ocrWarning: ocr.warning }
    }
    // Erkannten Text an der Stelle der leeren Seite einsetzen, damit die
    // Reihenfolge des Dokuments erhalten bleibt.
    const merged = pages.map((pageText, index) => ocr.textByPage.get(index + 1) ?? pageText)
    return {
      text: merged.join('\n').trim(),
      pageCount,
      ocrUsed: true,
      ocrWarning: ocr.warning
    }
  }

  if (!verdict.isScanned) {
    return { text, pageCount, ocrUsed: false }
  }

  logger.info('document-store', 'Scan erkannt, starte OCR-Fallback', {
    reason: verdict.reason,
    charsPerPage: Math.round(verdict.charsPerPage),
    pageCount
  })

  const ocr = await ocrPdf(destPath, settings.ocrLanguages, settings.ocrQuality, onProgress)

  // Bei 'gibberish' ist die vorhandene Textebene Muell (kaputtes Font-Encoding
  // oder eine misslungene Fremd-OCR). Sie darf dann NICHT gewinnen, nur weil
  // sie mehr Zeichen hat - genau das waere ein stiller Rueckfall auf Kauderwelsch.
  const textLayerUsable = verdict.kind !== 'gibberish'
  if (textLayerUsable && ocr.text.trim().length <= text.trim().length) {
    return { text, pageCount, ocrUsed: false, ocrWarning: ocr.warning }
  }
  if (ocr.text.trim().length === 0) {
    // OCR hat nichts geliefert - dann lieber die (schlechte) Textebene als nichts,
    // die Pruefung auf Lesbarkeit weiter unten faengt den Rest ab.
    return { text, pageCount, ocrUsed: false, ocrWarning: ocr.warning }
  }
  return {
    text: ocr.text,
    pageCount: pageCount ?? ocr.pagesProcessed,
    ocrUsed: true,
    ocrWarning: ocr.warning
  }
}

async function extractTextByType(
  destPath: string,
  ext: string,
  onProgress?: OcrProgress
): Promise<ExtractionResult> {
  if (ext === '.pdf') {
    return extractPdfWithOcrFallback(destPath, onProgress)
  }
  if (ext === '.docx') {
    const result = await extractDocx(destPath)
    return { text: result.text, pageCount: null, ocrUsed: false }
  }
  if (ext === '.xlsx') {
    const result = await extractXlsx(destPath)
    return { text: result.text, pageCount: result.sheetCount, ocrUsed: false }
  }
  if (isPlainTextExtension(ext)) {
    const result = await extractPlainText(destPath)
    return { text: result.text, pageCount: result.pageCount, ocrUsed: false }
  }
  if (isEmailExtension(ext)) {
    const result = await extractEml(destPath)
    return { text: result.text, pageCount: result.pageCount, ocrUsed: false }
  }
  if (isImageExtension(ext)) {
    const settings = getSettings()
    const result = await recognizeImage(destPath, settings.ocrLanguages, settings.ocrQuality)
    return { text: result.text, pageCount: 1, ocrUsed: true }
  }
  throw new Error(`Nicht unterstützter Dateityp: ${ext}`)
}

export async function importDocument(
  filePath: string,
  onProgress?: OcrProgress
): Promise<DoziiDocument> {
  const ext = extname(filePath).toLowerCase()
  const filename = basename(filePath)

  // Validate extension against allow-list
  if (!SUPPORTED_EXTENSION_SET.has(ext)) {
    const legacyHint = LEGACY_OFFICE_HINTS[ext]
    if (legacyHint) {
      throw new Error(`Das alte Office-Format "${ext}" wird nicht unterstützt. ${legacyHint}`)
    }
    throw new Error(
      `Dateityp "${ext}" wird nicht unterstützt. Erlaubt: ${[...SUPPORTED_EXTENSION_SET].join(', ')}`
    )
  }

  // Validate source file exists and is regular + size limit
  const sourceStat = await stat(filePath).catch(() => null)
  if (!sourceStat || !sourceStat.isFile()) {
    throw new Error(`Datei "${filename}" nicht gefunden oder nicht lesbar`)
  }
  if (sourceStat.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(
      `Datei "${filename}" ist zu gross (${Math.round(sourceStat.size / (1024 * 1024))} MB). Max: 200 MB.`
    )
  }
  if (sourceStat.size === 0) {
    throw new Error(`Datei "${filename}" ist leer`)
  }

  const db = getDb()
  const docsDir = getDocumentsDir()
  await mkdir(docsDir, { recursive: true })

  const id = randomUUID()
  const mimeType = getMimeType(ext)
  const destPath = join(docsDir, `${id}${ext}`)

  // Copy file to managed storage
  await copyFile(filePath, destPath)
  logger.debug('document-store', 'File copied to managed storage', { id, ext })

  // Extract text - if this fails, we must clean up the copied file
  let extractedText: string
  let pageCount: number | null
  let ocrUsed: boolean
  let importWarning: string | null

  try {
    const extracted = await extractTextByType(destPath, ext, onProgress)
    const capped = capExtractedText(extracted.text.trim(), extracted.ocrWarning ?? null)
    extractedText = capped.text
    pageCount = extracted.pageCount
    ocrUsed = extracted.ocrUsed
    importWarning = capped.warning
    if (importWarning) {
      logger.warn('document-store', 'Texterkennung/Extraktion mit Hinweis', {
        id,
        ext,
        warning: importWarning
      })
    }
  } catch (err) {
    // Rollback: remove the copied file
    await unlink(destPath).catch((unlinkErr) => {
      logger.warn('document-store', 'Failed to rollback copied file after extraction error', {
        id,
        unlinkError: unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)
      })
    })
    logger.error('document-store', 'Extraction failed', {
      id,
      ext,
      error: err instanceof Error ? err.message : String(err)
    })
    throw new Error(
      `Text konnte nicht aus "${filename}" extrahiert werden: ${err instanceof Error ? err.message : 'Unbekannter Fehler'}`,
      { cause: err }
    )
  }

  // Reject empty extractions - user needs to know the doc is unusable
  if (extractedText.length === 0) {
    await unlink(destPath).catch(() => {
      /* best effort */
    })
    throw new Error(
      `Keine Textinhalte in "${filename}" gefunden. Mögliche Ursachen:\n` +
        '• PDF ist passwortgeschützt\n' +
        '• PDF ist ein Scan ohne OCR - bitte als Bild importieren\n' +
        '• Dokument ist beschädigt\n' +
        '• Datei enthält nur Bilder'
    )
  }

  // Reject garbled/binary extractions - would make the model hallucinate
  const printCheck = checkPrintability(extractedText)
  if (!printCheck.ok) {
    await unlink(destPath).catch(() => {
      /* best effort */
    })
    // Privacy: niemals Dokumentinhalt oder Dateinamen loggen, nur Metriken
    logger.warn('document-store', 'Rejected document due to low printability', {
      id,
      ext,
      printableRatio: printCheck.printableRatio,
      controlRatio: printCheck.controlRatio,
      reason: printCheck.reason
    })
    throw new Error(
      `Text-Extraktion fehlgeschlagen in "${filename}":\n${printCheck.reason}\n\n` +
        'Mögliche Lösungen:\n' +
        '• PDF ist ein gescannter Scan - als JPG/PNG exportieren und importieren (OCR)\n' +
        '• PDF ist beschädigt - bitte neu erstellen\n' +
        '• Dokument verwendet ein unbekanntes Encoding'
    )
  }

  logger.info('document-store', 'Extraction quality OK', {
    id,
    ext,
    printableRatio: Math.round(printCheck.printableRatio * 100) / 100,
    textLength: extractedText.length
  })

  const wordCount = extractedText.split(/\s+/).filter(Boolean).length
  const detectedLanguage = extractedText.length > 50 ? detectLanguage(extractedText) : null
  const now = new Date().toISOString()

  const doc: typeof schema.documents.$inferInsert = {
    id,
    filename,
    originalPath: destPath,
    mimeType,
    fileSize: sourceStat.size,
    pageCount,
    wordCount,
    detectedLanguage,
    extractedText,
    thumbnailPath: null,
    ocrUsed: ocrUsed ? 1 : 0,
    importWarning,
    createdAt: now,
    updatedAt: now
  }

  try {
    db.insert(schema.documents).values(doc).run()
  } catch (err) {
    await unlink(destPath).catch(() => {
      /* best effort rollback */
    })
    throw err
  }
  logger.info('document-store', 'Document imported', {
    id,
    ext,
    wordCount,
    pageCount,
    detectedLanguage
  })
  return rowToDocument(doc as DocumentRow)
}

export function getDocumentById(id: string): DoziiDocument | undefined {
  const db = getDb()
  const row = db.select().from(schema.documents).where(eq(schema.documents.id, id)).get()
  return row ? rowToDocument(row) : undefined
}

/**
 * Re-extract text for an already-imported document. Used when the original
 * extraction was corrupted (e.g. documents imported before the Buffer->Uint8Array
 * fix). The file itself stays; only extractedText/wordCount/language/updatedAt
 * are refreshed. Runs through the same printability validation as fresh imports.
 */
export async function reImportDocument(
  id: string,
  onProgress?: OcrProgress
): Promise<DoziiDocument> {
  const db = getDb()
  const doc = getDocumentById(id)
  if (!doc) {
    throw new Error(`Dokument ${id} nicht gefunden`)
  }

  const docsDir = getDocumentsDir()
  if (!isInsideDir(docsDir, doc.originalPath)) {
    logger.warn('document-store', 'Refusing to re-import file outside managed dir', { id })
    throw new Error('Original-Datei liegt außerhalb des verwalteten Dokumentordners')
  }

  const ext = extname(doc.originalPath).toLowerCase()
  logger.info('document-store', 'Re-importing document', { id, ext })

  // Check the file still exists on disk and fits size limits
  const fileStat = await stat(doc.originalPath).catch(() => null)
  if (!fileStat || !fileStat.isFile()) {
    throw new Error(
      `Original-Datei nicht mehr vorhanden: "${doc.filename}" - bitte das Dokument neu importieren`
    )
  }
  if (fileStat.size === 0 || fileStat.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(`Original-Datei "${doc.filename}" ist leer oder überschreitet 200 MB`)
  }

  // Re-run extraction (same pipeline as fresh import)
  let extractedText: string
  let pageCount: number | null
  let ocrUsed: boolean
  let reImportWarning: string | null
  try {
    const extracted = await extractTextByType(doc.originalPath, ext, onProgress)
    const capped = capExtractedText(extracted.text.trim(), extracted.ocrWarning ?? null)
    extractedText = capped.text
    pageCount = extracted.pageCount
    ocrUsed = extracted.ocrUsed
    reImportWarning = capped.warning
  } catch (err) {
    logger.error('document-store', 'Re-import extraction failed', {
      id,
      ext,
      error: err instanceof Error ? err.message : String(err)
    })
    throw new Error(
      `Text konnte nicht erneut aus "${doc.filename}" extrahiert werden: ${err instanceof Error ? err.message : 'Unbekannter Fehler'}`,
      { cause: err }
    )
  }

  if (extractedText.length === 0) {
    throw new Error(
      `Keine Textinhalte in "${doc.filename}" gefunden.\n` +
        'Das PDF ist vermutlich ein Scan oder beschädigt.'
    )
  }

  // Printability validation
  const printCheck = checkPrintability(extractedText)
  if (!printCheck.ok) {
    logger.warn('document-store', 'Re-import produced low-quality text', {
      id,
      printableRatio: printCheck.printableRatio,
      reason: printCheck.reason
    })
    throw new Error(
      `Neu-Extraktion fehlgeschlagen: ${printCheck.reason}\n` +
        'Das PDF lässt sich mit unpdf nicht sauber lesen.'
    )
  }

  const wordCount = extractedText.split(/\s+/).filter(Boolean).length
  const detectedLanguage = extractedText.length > 50 ? detectLanguage(extractedText) : null
  const now = new Date().toISOString()

  db.transaction((tx) => {
    tx.update(schema.documents)
      .set({
        extractedText,
        ocrUsed: ocrUsed ? 1 : 0,
        importWarning: reImportWarning,
        wordCount,
        detectedLanguage,
        pageCount,
        updatedAt: now
      })
      .where(eq(schema.documents.id, id))
      .run()
    // Veralteten Ersteindruck und alte Fristen verwerfen, damit sie nicht dem neuen Text widersprechen.
    tx.delete(schema.firstImpressions).where(eq(schema.firstImpressions.documentId, id)).run()
    tx.delete(schema.deadlines).where(eq(schema.deadlines.documentId, id)).run()
  })

  logger.info('document-store', 'Document re-imported successfully', {
    id,
    ext,
    wordCount,
    pageCount,
    printableRatio: Math.round(printCheck.printableRatio * 100) / 100
  })

  const updated = getDocumentById(id)
  if (!updated) {
    throw new Error('Interner Fehler: Dokument nach Update nicht lesbar')
  }
  return updated
}

export async function deleteDocument(id: string): Promise<void> {
  const db = getDb()
  const doc = getDocumentById(id)
  if (!doc) return

  // Safety: only unlink files that live inside our managed documents dir
  const docsDir = getDocumentsDir()
  if (!isInsideDir(docsDir, doc.originalPath)) {
    logger.warn('document-store', 'Refusing to unlink file outside managed dir', { id })
  } else {
    try {
      await unlink(doc.originalPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        logger.warn('document-store', 'Could not unlink document file', {
          id,
          code,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  db.delete(schema.documents).where(eq(schema.documents.id, id)).run()
  logger.info('document-store', 'Document deleted', { id })
}

// ============================================================================
// Listen und Suche (ohne Volltext ueber IPC)
// ============================================================================

/**
 * Spaltenauswahl fuer Listenansichten. `extractedText` bleibt bewusst draussen:
 * die Historie hat frueher jedes Dokument samt Volltext in den Renderer geladen
 * und dort gefiltert - bei ein paar hundert Dokumenten sind das zweistellige
 * Megabyte pro Seitenaufruf.
 */
const SUMMARY_COLUMNS = {
  id: schema.documents.id,
  filename: schema.documents.filename,
  mimeType: schema.documents.mimeType,
  fileSize: schema.documents.fileSize,
  pageCount: schema.documents.pageCount,
  wordCount: schema.documents.wordCount,
  detectedLanguage: schema.documents.detectedLanguage,
  ocrUsed: schema.documents.ocrUsed,
  createdAt: schema.documents.createdAt,
  updatedAt: schema.documents.updatedAt,
  snippet: sql<string>`substr(${schema.documents.extractedText}, 1, ${SNIPPET_CHARS})`
}

type SummaryRow = Omit<DocumentSummary, 'ocrUsed'> & { ocrUsed: number }

function toSummary(row: SummaryRow): DocumentSummary {
  return { ...row, ocrUsed: row.ocrUsed === 1 }
}

export function listDocumentSummaries(): DocumentSummary[] {
  const db = getDb()
  return db
    .select(SUMMARY_COLUMNS)
    .from(schema.documents)
    .orderBy(desc(schema.documents.createdAt))
    .all()
    .map(toSummary)
}

/**
 * Volltextsuche ueber Dateiname und Inhalt - laeuft in SQLite, nicht im
 * Renderer. LIKE ist bei SQLite nur fuer ASCII case-insensitiv, deshalb
 * vergleichen wir beide Seiten in Kleinschreibung.
 */
export function searchDocuments(query: string): DocumentSummary[] {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return listDocumentSummaries()

  const db = getDb()
  const pattern = `%${escapeLikePattern(needle)}%`
  return db
    .select(SUMMARY_COLUMNS)
    .from(schema.documents)
    .where(
      or(
        sql`u_lower(${schema.documents.filename}) LIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`,
        sql`u_lower(${schema.documents.extractedText}) LIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`
      )
    )
    .orderBy(desc(schema.documents.createdAt))
    .limit(MAX_SEARCH_RESULTS)
    .all()
    .map(toSummary)
}

// ============================================================================
// Text-Import (Zwischenablage)
// ============================================================================

/**
 * Leitet einen Dateinamen aus der ersten sinnvollen Zeile des Textes ab.
 * "Bescheid ueber Arbeitslosengeld II" -> "Bescheid ueber Arbeitslosengeld II.txt"
 */
/** Zeichen, die Windows in Dateinamen nicht erlaubt (Backslash ueber den Code, um Escaping zu sparen). */
const FORBIDDEN_FILENAME_CHARS = new Set([
  '<',
  '>',
  ':',
  '"',
  '/',
  '|',
  '?',
  '*',
  String.fromCharCode(92)
])

function sanitizeFilenamePart(raw: string): string {
  const cleaned = [...raw.slice(0, 80)]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0
      return code < 0x20 || FORBIDDEN_FILENAME_CHARS.has(char) ? ' ' : char
    })
    .join('')
  return cleaned
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
}

function deriveTitle(text: string): string {
  const firstLine = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length >= 3)
  return sanitizeFilenamePart((firstLine ?? 'Eingefügter Text').slice(0, 60)) || 'Eingefügter Text'
}

/**
 * Importiert direkt eingefuegten Text. Die Zielgruppe kopiert Behoerdenpost
 * oft aus einem Portal oder einer Mail - dann gibt es gar keine Datei.
 * Der Text wird trotzdem als .txt in der verwalteten Ablage gespeichert,
 * damit Re-Import, Export und Loeschen identisch funktionieren.
 */
export async function importTextDocument(payload: {
  text: string
  title?: string
}): Promise<DoziiDocument> {
  const extractedText = payload.text.trim()
  if (extractedText.length === 0) {
    throw new Error('Der eingefügte Text ist leer.')
  }

  const printCheck = checkPrintability(extractedText)
  if (!printCheck.ok) {
    logger.warn('document-store', 'Rejected text import due to low printability', {
      printableRatio: printCheck.printableRatio,
      controlRatio: printCheck.controlRatio,
      reason: printCheck.reason
    })
    throw new Error(`Eingefügter Text konnte nicht verarbeitet werden: ${printCheck.reason}`)
  }

  const db = getDb()
  const docsDir = getDocumentsDir()
  await mkdir(docsDir, { recursive: true })

  const id = randomUUID()
  const destPath = join(docsDir, `${id}.txt`)
  const rawTitle = payload.title?.trim()
    ? sanitizeFilenamePart(payload.title.trim().replace(/\.txt$/i, ''))
    : ''
  const title = (rawTitle || deriveTitle(extractedText)) + '.txt'

  await writeFile(destPath, extractedText, 'utf-8')

  const wordCount = extractedText.split(/\s+/).filter(Boolean).length
  const detectedLanguage = extractedText.length > 50 ? detectLanguage(extractedText) : null
  const now = new Date().toISOString()

  const doc: typeof schema.documents.$inferInsert = {
    id,
    filename: title,
    originalPath: destPath,
    mimeType: 'text/plain',
    fileSize: Buffer.byteLength(extractedText, 'utf-8'),
    pageCount: null,
    wordCount,
    detectedLanguage,
    extractedText,
    thumbnailPath: null,
    ocrUsed: 0,
    importWarning: null,
    createdAt: now,
    updatedAt: now
  }

  try {
    db.insert(schema.documents).values(doc).run()
  } catch (err) {
    await unlink(destPath).catch(() => {
      /* best effort rollback */
    })
    throw err
  }
  logger.info('document-store', 'Text document imported', { id, wordCount, detectedLanguage })
  return rowToDocument(doc as DocumentRow)
}
