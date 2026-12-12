import { eq } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { buildFirstImpressionPrompt } from '../prompts/first-impression.prompt'
import { extractJsonObject } from '../lib/extract-json'
import { getSettings } from './settings.service'
import { chatOnce, getPreferredBackgroundNumCtx } from './ollama-client.service'
import { DEFAULT_NUM_CTX } from '../config/constants'
import { logger } from './logger.service'
import {
  ANALYSIS_MODES,
  DOCUMENT_TYPE_CATEGORIES,
  type AnalysisMode,
  type DocumentTypeCategory,
  type FirstImpression
} from '@shared/types'

const ALLOWED_MODES = new Set<AnalysisMode>(ANALYSIS_MODES)
const DOCUMENT_TYPES = new Set<string>(DOCUMENT_TYPE_CATEGORIES)

/** Unbekanntes vom Modell (oder aus alten Datensaetzen) wird 'sonstiges'. */
function toDocumentType(value: unknown): DocumentTypeCategory {
  return typeof value === 'string' && DOCUMENT_TYPES.has(value)
    ? (value as DocumentTypeCategory)
    : 'sonstiges'
}

/**
 * Load an existing first impression for the given document, or null.
 */
export function getFirstImpression(documentId: string): FirstImpression | null {
  const db = getDb()
  const row = db
    .select()
    .from(schema.firstImpressions)
    .where(eq(schema.firstImpressions.documentId, documentId))
    .get()
  if (!row) return null
  return {
    documentId: row.documentId,
    documentType: toDocumentType(row.documentType),
    recommendedMode: row.recommendedMode as AnalysisMode,
    firstImpression: row.firstImpression,
    modelUsed: row.modelUsed,
    createdAt: row.createdAt
  }
}

/** Vermeidet doppelte parallele LLM-Laeufe fuer dasselbe Dokument. */
const inFlight = new Map<string, Promise<FirstImpression | null>>()

/**
 * Generate a first impression for a document. Non-blocking, non-fatal:
 * if anything fails (no model, Ollama down, JSON parse error), we log and
 * return null - the feature is optional.
 */
export async function generateFirstImpression(
  documentId: string,
  model: string
): Promise<FirstImpression | null> {
  // Already have one? Don't re-run
  const existing = getFirstImpression(documentId)
  if (existing) return existing

  const running = inFlight.get(documentId)
  if (running) return running

  const promise = runFirstImpression(documentId, model).finally(() => {
    inFlight.delete(documentId)
  })
  inFlight.set(documentId, promise)
  return promise
}

async function runFirstImpression(
  documentId: string,
  model: string
): Promise<FirstImpression | null> {
  const db = getDb()
  const doc = db.select().from(schema.documents).where(eq(schema.documents.id, documentId)).get()

  if (!doc || !doc.extractedText) {
    logger.debug('first-impression', 'No document or empty text - skipping', { documentId })
    return null
  }

  // Take only the first 800 chars as the sample - keeps the prompt tiny
  // so the model can answer in 1-3 seconds even on small hardware.
  const sample = doc.extractedText.slice(0, 800)
  const prompt = buildFirstImpressionPrompt(sample, getSettings().language)

  const startTime = Date.now()
  logger.info('first-impression', 'Generating for document', {
    documentId,
    sampleLength: sample.length,
    model
  })

  try {
    // Ueber chatOnce: net.fetch ohne Zeitlimit, think: false (sonst liefern
    // Denk-Modelle wie qwen3 nur Gedanken und kein JSON) und Stream-Zaehlung.
    const content = await chatOnce({
      model,
      system: prompt.system,
      prompt: prompt.user,
      temperature: 0.1,
      // Kontextfenster an den laufenden Modell-Slot angleichen (mind. 8192),
      // sonst entlaedt Ollama das Modell fuer num_ctx=2048 und laedt es bei
      // der Analyse sofort wieder neu (~15s Pause pro Wechsel).
      numCtx: getPreferredBackgroundNumCtx(model, DEFAULT_NUM_CTX),
      // Hard-cap output: we only need ~100 tokens of JSON
      numPredict: 200,
      background: true
    })

    const parsed = extractJsonObject(content)
    if (!parsed) {
      // Privacy: Modell-Antwort enthält Dokumentinhalt - nur Länge loggen
      logger.warn('first-impression', 'Could not parse JSON from model response', {
        documentId,
        contentLength: content.length
      })
      return null
    }

    const documentType = toDocumentType(parsed.documentType)
    const recommendedModeRaw =
      typeof parsed.recommendedMode === 'string' ? parsed.recommendedMode : 'freeform'
    const recommendedMode = ALLOWED_MODES.has(recommendedModeRaw as AnalysisMode)
      ? (recommendedModeRaw as AnalysisMode)
      : 'freeform'
    const firstImpression =
      typeof parsed.firstImpression === 'string' ? parsed.firstImpression.slice(0, 200) : ''

    if (!firstImpression) {
      logger.warn('first-impression', 'Empty firstImpression in model response', {
        documentId
      })
      return null
    }

    const now = new Date().toISOString()
    const row: typeof schema.firstImpressions.$inferInsert = {
      documentId,
      documentType,
      recommendedMode,
      firstImpression,
      modelUsed: model,
      createdAt: now
    }

    // Atomares Upsert per Primary Key (documentId) statt Delete+Insert.
    db.insert(schema.firstImpressions)
      .values(row)
      .onConflictDoUpdate({
        target: schema.firstImpressions.documentId,
        set: {
          documentType,
          recommendedMode,
          firstImpression,
          modelUsed: model,
          createdAt: now
        }
      })
      .run()

    logger.info('first-impression', 'Generated successfully', {
      documentId,
      documentType,
      recommendedMode,
      durationMs: Date.now() - startTime
    })

    return {
      documentId,
      documentType,
      recommendedMode,
      firstImpression,
      modelUsed: model,
      createdAt: now
    }
  } catch (err) {
    logger.warn('first-impression', 'Generation failed - non-fatal, feature is optional', {
      documentId,
      error: err instanceof Error ? err.message : String(err)
    })
    return null
  }
}
