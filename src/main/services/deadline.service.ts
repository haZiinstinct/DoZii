import { randomUUID } from 'crypto'
import { asc, eq } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { getDocumentById } from './document-store.service'
import { chatOnce, getPreferredBackgroundNumCtx } from './ollama-client.service'
import { buildDeadlineExtractPrompt } from '../prompts/deadline-extract.prompt'
import { needsThinking } from '@shared/model-catalog'
import { parseDeadlineAnchors } from '../lib/parse-deadline-anchors'
import { computeDeadline } from '@shared/deadline-calc'
import { findDeadlineAnchors } from '@shared/fristen-radar'
import { mergeAnchors } from '@shared/deadline-merge'
import { logger } from './logger.service'
import { DEFAULT_NUM_CTX } from '../config/constants'
import type {
  Deadline,
  DeadlineAnchor,
  DeadlineScanResult,
  DeadlineWithDocument
} from '@shared/types'

const SOURCE = 'deadline.service'

/**
 * Wie viel Text der Fristen-Extraktion vorgelegt wird. Fristen stehen fast
 * immer im Kopf (Bescheiddatum) und am Ende (Rechtsbehelfsbelehrung) - bei
 * langen Dokumenten schicken wir deshalb Anfang UND Ende statt nur den Anfang.
 */
const HEAD_CHARS = 4000
const TAIL_CHARS = 5000

function focusOnDeadlineParts(text: string): string {
  if (text.length <= HEAD_CHARS + TAIL_CHARS) return text
  const head = text.slice(0, HEAD_CHARS)
  const tail = text.slice(-TAIL_CHARS)
  return `${head}\n\n[... Mittelteil ausgelassen ...]\n\n${tail}`
}

/** Heutiges Datum als ISO-Tag in lokaler Zeit (nicht UTC - Fristen sind lokal). */
export function todayIso(now: Date = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Unlesbarer Eintrag -> null, dann zeigt die Karte den deutschen Satz aus `note`. */
function parseNoteParts(raw: string | null): Deadline['noteParts'] {
  if (!raw) return null
  try {
    return JSON.parse(raw) as Deadline['noteParts']
  } catch {
    return null
  }
}

function rowToDeadline(row: typeof schema.deadlines.$inferSelect): Deadline {
  return {
    id: row.id,
    documentId: row.documentId,
    kind: row.kind as Deadline['kind'],
    label: row.label,
    dueDateIso: row.dueDate,
    latestDueDateIso: row.latestDueDate ?? null,
    startDateIso: row.startDate,
    periodText: row.periodText,
    quote: row.quote,
    confidence: row.confidence as Deadline['confidence'],
    source: row.source as Deadline['source'],
    note: row.note,
    noteParts: parseNoteParts(row.noteParts),
    createdAt: row.createdAt
  }
}

export function getDeadlinesForDocument(documentId: string): Deadline[] {
  const db = getDb()
  return db
    .select()
    .from(schema.deadlines)
    .where(eq(schema.deadlines.documentId, documentId))
    .orderBy(asc(schema.deadlines.dueDate))
    .all()
    .map(rowToDeadline)
}

/**
 * Alle Fristen aller Dokumente, faelligste zuerst. Fuer die Sidebar - wer drei
 * Bescheide importiert hat, soll nicht jeden einzeln oeffnen muessen, um zu
 * sehen, was zuerst ablaeuft.
 */
export function getUpcomingDeadlines(): DeadlineWithDocument[] {
  const db = getDb()
  return db
    .select({ deadline: schema.deadlines, filename: schema.documents.filename })
    .from(schema.deadlines)
    .innerJoin(schema.documents, eq(schema.deadlines.documentId, schema.documents.id))
    .orderBy(asc(schema.deadlines.dueDate))
    .all()
    .map((row) => ({ ...rowToDeadline(row.deadline), filename: row.filename }))
}

function persist(documentId: string, deadlines: Deadline[]): void {
  const db = getDb()
  // Atomar in einer Transaktion: ein Fehler beim Einfuegen darf niemals die
  // zuvor geloeschten Fristen im leeren Zustand hinterlassen.
  db.transaction((tx) => {
    tx.delete(schema.deadlines).where(eq(schema.deadlines.documentId, documentId)).run()
    for (const d of deadlines) {
      tx.insert(schema.deadlines)
        .values({
          id: d.id,
          documentId: d.documentId,
          kind: d.kind,
          label: d.label,
          dueDate: d.dueDateIso,
          latestDueDate: d.latestDueDateIso,
          startDate: d.startDateIso,
          periodText: d.periodText,
          quote: d.quote,
          confidence: d.confidence,
          source: d.source,
          note: d.note,
          noteParts: d.noteParts ? JSON.stringify(d.noteParts) : null,
          createdAt: d.createdAt
        })
        .run()
    }
  })
}

/**
 * Rechnet die Anker in Fristen um. Reine Funktion ausser der ID-Vergabe -
 * die eigentliche Datumsmathematik steckt in @shared/deadline-calc und ist
 * dort ausfuehrlich getestet.
 */
export function anchorsToDeadlines(
  documentId: string,
  anchors: DeadlineAnchor[],
  today: string,
  documentText: string,
  createdAt: string
): Deadline[] {
  const result: Deadline[] = []
  const seen = new Set<string>()

  for (const anchor of anchors) {
    // Der Hinweis hilft dem Regelkatalog, Bussgeld (2 Wochen) von
    // Steuerbescheid (1 Monat) zu unterscheiden.
    const computed = computeDeadline({ anchor, todayIso: today, hint: documentText })
    if (!computed) {
      logger.debug(SOURCE, 'Anker ohne berechenbares Datum verworfen', { kind: anchor.kind })
      continue
    }
    // Dubletten (gleiche Art, gleiches Datum) zusammenfassen.
    const key = `${anchor.kind}|${computed.dueDateIso}`
    if (seen.has(key)) continue
    seen.add(key)

    result.push({
      id: randomUUID(),
      documentId,
      kind: anchor.kind,
      label: anchor.label || anchor.kind,
      dueDateIso: computed.dueDateIso,
      latestDueDateIso: computed.latestDueDateIso,
      startDateIso: anchor.startDateIso,
      periodText: anchor.periodText,
      quote: anchor.quote,
      confidence: computed.confidence,
      source: computed.source,
      note: computed.note,
      noteParts: computed.noteParts,
      createdAt
    })
  }
  return result
}

/**
 * Durchsucht ein Dokument nach Fristen: ein kleiner Modell-Durchlauf liest die
 * Anker (Startdatum, Fristtext, Zitat), gerechnet wird anschliessend
 * deterministisch in TypeScript.
 *
 * Wirft nicht - eine fehlgeschlagene Fristensuche darf nie die Analyse kippen.
 */
export async function scanDeadlines(
  documentId: string,
  modelName: string
): Promise<DeadlineScanResult> {
  const doc = getDocumentById(documentId)
  if (!doc || !doc.extractedText) {
    return { ok: false, deadlines: [], error: 'Dokument hat keinen Text.' }
  }

  try {
    const { system, user } = buildDeadlineExtractPrompt(focusOnDeadlineParts(doc.extractedText))
    const raw = await chatOnce({
      model: modelName,
      system,
      prompt: user,
      temperature: 0.1,
      numCtx: getPreferredBackgroundNumCtx(modelName, DEFAULT_NUM_CTX),
      think: needsThinking(modelName),
      background: true
    })

    const modelAnchors = parseDeadlineAnchors(raw, doc.extractedText, (unverified) => {
      logger.warn(SOURCE, 'Fristen ohne Beleg im Dokument verworfen', { documentId, unverified })
    })
    const today = todayIso()
    const anchors = mergeAnchors(
      findDeadlineAnchors(doc.extractedText),
      modelAnchors,
      today,
      doc.extractedText
    )
    const deadlines = anchorsToDeadlines(
      documentId,
      anchors,
      today,
      doc.extractedText,
      new Date().toISOString()
    )
    persist(documentId, deadlines)

    logger.info(SOURCE, 'Fristen erkannt', {
      documentId,
      anchors: anchors.length,
      deadlines: deadlines.length
    })
    return { ok: true, deadlines }
  } catch (err) {
    // Wichtig: KEIN persist() im Fehlerfall. Ein gescheiterter zweiter Lauf
    // haette sonst die beim ersten Lauf gefundenen Fristen geloescht.
    const message = err instanceof Error ? err.message : String(err)
    logger.warn(SOURCE, 'Fristensuche fehlgeschlagen', { documentId, error: message })
    return { ok: false, deadlines: getDeadlinesForDocument(documentId), error: message }
  }
}
