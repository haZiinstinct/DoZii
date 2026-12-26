import { BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import { and, eq } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { getDocumentById } from './document-store.service'
import { getSettings } from './settings.service'
import {
  streamChat,
  warmupModel,
  chatOnce,
  showModel,
  isAbortError,
  hasForegroundStreams,
  waitForIdleForegroundStreams
} from './ollama-client.service'
import { getModelContextLimit } from './context-window.service'
import { scanDeadlines, todayIso } from './deadline.service'
import {
  buildPrompt,
  documentTokenBudget,
  promptOverheadTokens,
  responseReserveTokens,
  type AnalysisMode,
  type BuildPromptOptions
} from '../prompts/prompt-builder'
import { buildArbeitszeugnisVerifyPrompt } from '../prompts/arbeitszeugnis-verify.prompt'
import { buildJsonReducePrompt, buildMarkdownReducePrompt } from '../prompts/chunk-reduce.prompt'
import { PLAIN_HEADINGS_DE, PLAIN_HEADINGS_EN } from '../prompts/plain-language.prompt'
import { estimateTokens } from '../prompts/token-budget'
import { splitIntoChunks } from '@shared/chunk-text'
import { pickNumCtx } from '@shared/context-window-calc'
import { isHeavyModeCapable, needsThinking } from '@shared/model-catalog'
import { extractJsonObject } from '../lib/extract-json'
import { logger } from './logger.service'
import { currentRun, withRun } from './stream-run'
import { CHARS_PER_TOKEN, CHUNK_OVERLAP_TOKENS, MAX_CHUNKS } from '../config/constants'
import { freemem } from 'os'
import type {
  Analysis,
  AnalysisExtra,
  AnalysisNotice,
  AnalysisPhaseEvent,
  AnalysisRunResult
} from '@shared/types'

const TRUNCATION_NOTICE =
  '\n\n---\n*Hinweis: Das Dokument überschreitet das Kontextfenster des Modells. ' +
  'Es wurde für diese Analyse am Ende gekürzt - das Ergebnis deckt nicht das gesamte Dokument ab. ' +
  'Für eine vollständige Analyse ein Modell mit größerem Kontextfenster wählen oder das Dokument teilen.*'

/**
 * Modi, deren Ausgabe sich abschnittsweise erzeugen und danach zusammenfuehren
 * laesst. Das Arbeitszeugnis fehlt bewusst: Zeugnisse sind kurz, und die
 * Gesamtnote braucht das vollstaendige Dokument in einem Durchgang.
 * `letter` ebenfalls nicht - ein Brief wird als Ganzes geschrieben.
 */
const CHUNKABLE_MODES = new Set<AnalysisMode>(['plain', 'summary', 'contract'])

/** Trenner zwischen Teilergebnissen, wenn das Zusammenfuehren nicht zustande kam. */
const CHUNK_SEPARATOR = ['', '', '---', '', ''].join('\n')

/** Modi, nach denen es sich lohnt, automatisch nach Fristen zu suchen. */
const DEADLINE_MODES = new Set<AnalysisMode>(['plain', 'summary', 'contract'])

/** Modi mit JSON-Ausgabe (fuer das Zusammenfuehren relevant). */
const JSON_MODES = new Set<AnalysisMode>(['arbeitszeugnis', 'contract'])

function sendPhase(win: BrowserWindow, phase: AnalysisPhaseEvent): void {
  if (!win.isDestroyed()) {
    win.webContents.send('analysis:phase', phase, currentRun()?.id)
  }
}

function isHeavyMode(mode: AnalysisMode): boolean {
  return mode === 'arbeitszeugnis' || mode === 'contract'
}

/**
 * Ermittelt das Kontextfenster fuer diesen Lauf. Frueher fest 8192 - moderne
 * Modelle koennen ein Vielfaches, und genau davon leben lange Vertraege.
 */
async function resolveNumCtx(
  modelName: string,
  neededTokens: number,
  minimumTokens: number
): Promise<number> {
  const settings = getSettings()
  const modelContextLimit = await getModelContextLimit(modelName, showModel)
  const decision = pickNumCtx({
    modelContextLimit,
    neededTokens,
    minimumTokens,
    freeRamGb: freemem() / 1024 ** 3,
    autoEnabled: settings.autoContextWindow
  })
  logger.info('analysis.service', 'Kontextfenster gewaehlt', {
    model: modelName,
    modelContextLimit,
    neededTokens,
    numCtx: decision.numCtx,
    capped: decision.capped,
    reason: decision.reason
  })
  return decision.numCtx
}

/**
 * Wie viel Dokument mindestens ins Fenster passen muss, damit eine Analyse
 * sinnvoll ist. Rund zwei Seiten - darunter bewertet das Modell einen
 * Ausschnitt und nennt das Ergebnis trotzdem eine Note.
 */
const MIN_DOCUMENT_TOKENS_FOR_MODE = 1500

/** Grober Aufschlag fuer das Geruest des Zusammenfuehren-Prompts. */
const REDUCE_OVERHEAD_TOKENS = 900

/**
 * Nimmt so viele Teilergebnisse, wie ins Budget passen - von vorne, damit der
 * Anfang des Dokuments erhalten bleibt. Passt nicht einmal das erste hinein,
 * wird es gekuerzt: ein gekuerztes erstes Teilergebnis ist immer noch besser
 * als eine Antwort, aus der Ollama den halben Prompt geworfen hat.
 */
function fitPartialsToBudget(partials: string[], budgetTokens: number): string[] {
  if (budgetTokens <= 0) return partials.slice(0, 1)
  const kept: string[] = []
  let used = 0
  for (const partial of partials) {
    const cost = estimateTokens(partial)
    if (used + cost > budgetTokens) break
    kept.push(partial)
    used += cost
  }
  if (kept.length === 0) {
    const maxChars = Math.floor(budgetTokens * CHARS_PER_TOKEN)
    return [partials[0].slice(0, Math.max(0, maxChars))]
  }
  return kept
}

/** Ueberschriften-Geruest fuer das Zusammenfuehren von Markdown-Teilergebnissen. */
function markdownFormatReminder(mode: AnalysisMode, language: string): string {
  if (mode === 'plain') {
    const h = language === 'de' ? PLAIN_HEADINGS_DE : PLAIN_HEADINGS_EN
    return [
      h.headline,
      h.urgency,
      h.about,
      h.demand,
      h.ifNothing,
      h.actions,
      h.facts,
      h.terms,
      h.gaps
    ]
      .map((heading) => `## ${heading}`)
      .join('\n\n')
  }
  // summary
  const headings =
    language === 'de'
      ? [
          'Dokumenttyp',
          'Wichtige Fakten',
          'Kernaussagen',
          'Zusammenfassung',
          'Handlungsbedarf',
          'Auffälligkeiten'
        ]
      : ['Document Type', 'Key Facts', 'Key Points', 'Summary', 'Action Items', 'Observations']
  return headings.map((heading) => `## ${heading}`).join('\n\n')
}

/**
 * Map-Reduce: Dokument in Abschnitte teilen, jeden einzeln analysieren, dann
 * zusammenfuehren. Nur das Zusammenfuehren wird gestreamt - die Teilergebnisse
 * wuerden den Nutzer sonst mit mehrfachen, widerspruechlichen Ausgaben verwirren.
 */
async function runChunked(params: {
  mode: AnalysisMode
  text: string
  language: string
  modelName: string
  numCtx: number
  win: BrowserWindow
  options: BuildPromptOptions
}): Promise<{ text: string; aborted: boolean; chunkCount: number; truncatedChunks: number }> {
  const { mode, text, language, modelName, numCtx, win, options } = params

  const budget = documentTokenBudget(mode, language, numCtx, options)
  const chunks = splitIntoChunks(text, {
    budgetTokens: budget,
    overlapTokens: CHUNK_OVERLAP_TOKENS,
    maxChunks: MAX_CHUNKS
  })

  logger.info('analysis.service', 'Chunked-Analyse gestartet', {
    mode,
    chunks: chunks.length,
    budget,
    numCtx
  })

  const partials: string[] = []
  // splitIntoChunks haelt MAX_CHUNKS ein, indem es die Abschnitte VERGROESSERT.
  // Bei sehr langen Dokumenten sind sie danach groesser als das Token-Budget
  // und buildPrompt kuerzt sie erneut. Das wurde frueher verschluckt - das
  // Ergebnis behauptete Vollstaendigkeit, obwohl mehr als die Haelfte des
  // Vertrags nie beim Modell ankam.
  let truncatedChunks = 0
  for (const chunk of chunks) {
    sendPhase(win, { kind: 'chunk', current: chunk.index + 1, total: chunks.length })
    const prompt = buildPrompt(mode, chunk.text, language, { ...options, numCtx })
    if (prompt.truncated) truncatedChunks++
    try {
      const partial = await chatOnce({
        model: modelName,
        system: prompt.system,
        prompt: prompt.user,
        temperature: prompt.temperature,
        numCtx,
        think: isHeavyMode(mode) && needsThinking(modelName)
      })
      if (partial.trim().length > 0) partials.push(partial)
    } catch (err) {
      // Stopp-Knopf waehrend der Abschnitts-Analyse: das ist kein Fehler.
      // Ohne diese Unterscheidung bekaeme der Nutzer eine rote Fehlermeldung,
      // obwohl er selbst abgebrochen hat - und die bereits fertigen Abschnitte
      // waeren verloren.
      if (isAbortError(err)) {
        logger.info('analysis.service', 'Chunked-Analyse abgebrochen', {
          fertigeAbschnitte: partials.length,
          gesamt: chunks.length
        })
        return {
          text: partials.join(CHUNK_SEPARATOR),
          aborted: true,
          chunkCount: chunks.length,
          truncatedChunks
        }
      }
      throw err
    }
  }

  if (partials.length === 0) {
    return { text: '', aborted: false, chunkCount: chunks.length, truncatedChunks }
  }
  if (partials.length === 1) {
    return { text: partials[0], aborted: false, chunkCount: chunks.length, truncatedChunks }
  }

  sendPhase(win, { kind: 'merging' })
  // Auch das Zusammenfuehren muss ins Kontextfenster passen - fuer JSON-Modi
  // (contract) zaehlt die groessere JSON-Antwortreserve, sonst wird das
  // zusammengefasste JSON am Ende abgeschnitten.
  const reduceBudget = numCtx - responseReserveTokens(mode) - REDUCE_OVERHEAD_TOKENS
  const fittedPartials = fitPartialsToBudget(partials, reduceBudget)
  if (fittedPartials.length < partials.length) {
    const dropped = partials.length - fittedPartials.length
    truncatedChunks += dropped
    logger.warn('analysis.service', 'Teilergebnisse fuers Zusammenfuehren gekuerzt', {
      von: partials.length,
      auf: fittedPartials.length,
      dropped,
      reduceBudget
    })
  }
  const reduce = JSON_MODES.has(mode)
    ? buildJsonReducePrompt(fittedPartials, language)
    : buildMarkdownReducePrompt(fittedPartials, language, markdownFormatReminder(mode, language))

  const merged = await streamChat({
    model: modelName,
    system: reduce.system,
    prompt: reduce.user,
    win,
    temperature: 0.1,
    numCtx,
    think: isHeavyMode(mode) && needsThinking(modelName),
    channel: 'analysis:chunk'
  })

  // Liefert das Zusammenfuehren nichts Brauchbares, sind die Teilergebnisse
  // immer noch besser als gar nichts.
  if (merged.text.trim().length === 0) {
    logger.warn('analysis.service', 'Zusammenfuehren lieferte leeren Text, nutze Teilergebnisse')
    return {
      text: partials.join(CHUNK_SEPARATOR),
      aborted: merged.aborted,
      chunkCount: chunks.length,
      truncatedChunks
    }
  }
  return {
    text: merged.text,
    aborted: merged.aborted,
    chunkCount: chunks.length,
    truncatedChunks
  }
}

/** Ergebnis einer frueheren Analyse als Beleg-Basis fuer den Brief (nur fuer dasselbe Dokument). */
function loadPriorAnalysis(analysisId: string | undefined, docId: string): string | undefined {
  if (!analysisId) return undefined
  const db = getDb()
  const row = db
    .select()
    .from(schema.analyses)
    .where(and(eq(schema.analyses.id, analysisId), eq(schema.analyses.documentId, docId)))
    .get()
  return row?.result
}

export async function runAnalysis(
  docId: string,
  mode: AnalysisMode,
  win: BrowserWindow,
  modelName: string,
  userQuestion?: string,
  extra: AnalysisExtra = {}
): Promise<AnalysisRunResult> {
  const doc = getDocumentById(docId)
  if (!doc) throw new Error(`Dokument ${docId} nicht gefunden`)
  if (!doc.extractedText) throw new Error('Dokument hat keinen extrahierten Text')

  // Ausgabesprache folgt der gewaehlten UI-Sprache (settings.language), nicht
  // der erkannten Dokumentsprache. (Arbeitszeugnis ignoriert das bewusst und
  // bleibt deutsch; der Brief ebenso - Behoerden lesen deutsch.)
  const language = getSettings().language || 'de'

  const options: BuildPromptOptions = {
    userQuestion,
    letterKind: extra.letterKind,
    userNotes: extra.userNotes,
    priorAnalysis: loadPriorAnalysis(extra.sourceAnalysisId, docId),
    todayIso: todayIso()
  }

  // Kontextfenster bestimmen: erst den Bedarf messen, dann das Fenster waehlen.
  //
  // Wichtig: der Bedarf wird am UNGEKUERZTEN Dokument gemessen. Frueher lief
  // dafuer buildPrompt() - das kuerzt aber bereits auf den Default von 8192,
  // sodass der gemessene Bedarf nie darueber lag und die Automatik das Fenster
  // nie vergroessert hat. Die Funktion war damit wirkungslos.
  const promptOverhead = promptOverheadTokens(mode, language, options)
  const neededTokens =
    promptOverhead + estimateTokens(doc.extractedText) + responseReserveTokens(mode)
  // Ohne dieses Minimum bleibt beim Zeugnis-Modus kein Platz fuer das
  // Dokument - das Modell benotet dann einen Dreizeiler.
  const minimumTokens = promptOverhead + responseReserveTokens(mode) + MIN_DOCUMENT_TOKENS_FOR_MODE
  const numCtx = await resolveNumCtx(modelName, neededTokens, minimumTokens)

  // Small model on heavy mode: warn but don't block. User may have chosen it intentionally.
  if (isHeavyMode(mode) && !isHeavyModeCapable(modelName)) {
    logger.warn('analysis.service', 'Heavy mode on small model - may fail or hallucinate', {
      mode,
      model: modelName,
      recommendation: 'Für beste Ergebnisse: qwen3:4b, gemma4:e4b-it-qat oder gemma4:12b'
    })
  }

  const startTime = Date.now()

  // Warmup mit Ziel-numCtx: laedt das Modell einmal mit dem passenden KV-Cache,
  // statt es bei default num_ctx (2048/4096) zu laden und direkt neu zu laden.
  try {
    await warmupModel(modelName, numCtx)
  } catch (err) {
    if (isAbortError(err)) {
      logger.info('analysis.service', 'Analysis aborted during model warmup', { docId, mode })
      return persistAnalysis({
        docId,
        mode,
        prompt: `[Abgebrochen waehrend Modell-Laden, Modus ${mode}]`,
        response: '',
        modelName,
        startTime,
        aborted: true
      })
    }
    throw err
  }

  const docBudget = documentTokenBudget(mode, language, numCtx, options)
  const useChunking =
    CHUNKABLE_MODES.has(mode) && estimateTokens(doc.extractedText) > docBudget && docBudget > 0

  let finalResponse: string
  let aborted: boolean
  let truncated = false
  let chunkCount = 0
  let truncatedChunks = 0
  // Der tatsaechlich benutzte User-Prompt - wird zur Nachvollziehbarkeit
  // mitgespeichert. Im Chunk-Pfad steht dort nur eine Notiz statt zwoelf
  // vollstaendiger Prompts.
  let promptForRecord: string

  if (useChunking) {
    const chunked = await runChunked({
      mode,
      text: doc.extractedText,
      language,
      modelName,
      numCtx,
      win,
      options
    })
    finalResponse = chunked.text
    aborted = chunked.aborted
    chunkCount = chunked.chunkCount
    truncatedChunks = chunked.truncatedChunks
    promptForRecord = `[${chunked.chunkCount} Abschnitte, Modus ${mode}]`
    if (truncatedChunks > 0) {
      logger.warn('analysis.service', 'Abschnitte mussten zusaetzlich gekuerzt werden', {
        docId,
        mode,
        truncatedChunks,
        chunkCount
      })
    }
  } else {
    const prompt = buildPrompt(mode, doc.extractedText, language, { ...options, numCtx })
    truncated = prompt.truncated
    promptForRecord = prompt.user
    if (truncated) {
      logger.warn('analysis.service', 'Document truncated to fit context window', {
        docId,
        mode,
        textLength: doc.extractedText.length,
        numCtx
      })
    }

    sendPhase(win, { kind: 'analyzing' })

    // -------------- PASS 1: Main analysis --------------
    const pass1 = await streamChat({
      model: modelName,
      system: prompt.system,
      prompt: prompt.user,
      win,
      temperature: prompt.temperature,
      numCtx,
      think: isHeavyMode(mode) && needsThinking(modelName),
      channel: 'analysis:chunk'
    })
    finalResponse = pass1.text
    aborted = pass1.aborted

    // If aborted during pass 1, save what we have and return immediately
    if (pass1.aborted) {
      return persistAnalysis({
        docId,
        mode,
        prompt: prompt.user,
        response: pass1.text,
        modelName,
        startTime,
        aborted: true
      })
    }

    if (pass1.text.trim().length === 0) {
      logger.warn('analysis.service', 'Empty response from model in pass 1', {
        docId,
        mode,
        modelName
      })
      throw new Error(
        `Modell "${modelName}" hat keine Antwort geliefert. Mögliche Ursachen:\n` +
          '• Modell ist nicht geladen oder abgestürzt\n' +
          '• Nicht genug RAM/VRAM für dieses Modell\n' +
          '• Ollama-Server Problem'
      )
    }

    // -------------- PASS 2: Verification (Arbeitszeugnis only) --------------
    // For Arbeitszeugnis we run a separate verification pass with fresh context
    // that strips any finding not backed by an exact quote from the original.
    // Skip Pass 2 if Pass 1 already identified the document as not a genuine Zeugnis.
    if (mode === 'arbeitszeugnis') {
      const pass1Json = extractJsonObject(pass1.text)
      const isNonZeugnis =
        pass1Json !== null &&
        (pass1Json.notGenuineZeugnis === true || pass1Json.notGenuineZeugnis === 'true')
      if (!isNonZeugnis) {
        const verified = await runVerificationPass({
          docId,
          documentText: doc.extractedText,
          pass1Response: pass1.text,
          modelName,
          numCtx,
          win
        })
        finalResponse = verified.text
        aborted = verified.aborted
      }
    }
  }

  if (!aborted && finalResponse.trim().length === 0) {
    throw new Error(
      `Modell "${modelName}" hat keine Antwort geliefert. Mögliche Ursachen:\n` +
        '• Modell ist nicht geladen oder abgestürzt\n' +
        '• Nicht genug RAM/VRAM für dieses Modell\n' +
        '• Ollama-Server Problem'
    )
  }

  // Truncation-Hinweis sichtbar ans Ergebnis hängen - ausser bei Modi, deren
  // Ergebnis als JSON geparst wird (der Hinweis würde den Parser gefährden;
  // der Marker steckt bereits im Dokumenttext).
  if (truncated && !JSON_MODES.has(mode)) {
    finalResponse += TRUNCATION_NOTICE
  }

  const result = persistAnalysis({
    docId,
    mode,
    prompt: promptForRecord,
    response: finalResponse,
    modelName,
    startTime,
    aborted,
    notice: { truncated, chunks: chunkCount, truncatedChunks }
  })

  // Fristen im Hintergrund suchen - das Analyseergebnis steht schon und soll
  // nicht darauf warten. Die UI bekommt Bescheid, sobald es Ergebnisse gibt.
  if (!aborted && DEADLINE_MODES.has(mode)) {
    void scanDeadlinesInBackground(docId, modelName, win)
  }

  return result
}

function isValidArbeitszeugnisObject(obj: Record<string, unknown> | null): boolean {
  if (!obj) return false
  if (obj.notGenuineZeugnis === true || obj.notGenuineZeugnis === 'true') return true
  if (!Array.isArray(obj.sections)) return false
  const hasGradeObj = (val: unknown): boolean =>
    typeof val === 'object' && val !== null && 'grade' in val
  return hasGradeObj(obj.contentGrade) || hasGradeObj(obj.overallGrade)
}

async function runVerificationPass(params: {
  docId: string
  documentText: string
  pass1Response: string
  modelName: string
  numCtx: number
  win: BrowserWindow
}): Promise<{ text: string; aborted: boolean }> {
  const { docId, documentText, pass1Response, modelName, numCtx, win } = params
  sendPhase(win, { kind: 'verifying' })
  logger.info('analysis.service', 'Starting verification pass', { docId })

  try {
    const verifyPrompts = buildArbeitszeugnisVerifyPrompt(documentText, pass1Response)
    // Pass 2 enthaelt Dokument UND Pass-1-Antwort plus bis zu 6000 Ausgabe-Tokens:
    // numCtx neu bemessen, damit Ollama nicht den Anfang des Zeugnisses abschiebt.
    const verifyReserve = responseReserveTokens('arbeitszeugnis')
    const verifyNeeded =
      estimateTokens(verifyPrompts.system) + estimateTokens(verifyPrompts.user) + verifyReserve
    const verifyNumCtx = Math.max(
      numCtx,
      await resolveNumCtx(modelName, verifyNeeded, verifyNeeded)
    )

    if (!win.isDestroyed()) {
      win.webContents.send('analysis:reset', undefined, currentRun()?.id)
    }
    const verifyResult = await streamChat({
      model: modelName,
      system: verifyPrompts.system,
      prompt: verifyPrompts.user,
      win,
      temperature: 0.1, // even lower for verification
      numCtx: verifyNumCtx,
      think: needsThinking(modelName),
      channel: 'analysis:chunk'
    })

    if (verifyResult.aborted) {
      logger.info('analysis.service', 'Verification pass aborted by user, keeping pass 1', {
        docId
      })
      return { text: pass1Response, aborted: true }
    }

    // Nur übernehmen, wenn Pass 2 ein schema-gueltiges Arbeitszeugnis-JSON liefert -
    // sonst ueberschreibt z.B. `{"verified": true}` oder Prosa die Pass-1-Analyse.
    const verifyJson = extractJsonObject(verifyResult.text)
    if (isValidArbeitszeugnisObject(verifyJson)) {
      logger.info('analysis.service', 'Verification pass completed', {
        docId,
        pass1Length: pass1Response.length,
        finalLength: verifyResult.text.length,
        verifyNumCtx
      })
      return { text: verifyResult.text, aborted: false }
    }
    logger.warn('analysis.service', 'Verification pass returned invalid schema, using pass 1', {
      docId
    })
  } catch (err) {
    logger.warn('analysis.service', 'Verification pass failed, using pass 1', {
      docId,
      error: err instanceof Error ? err.message : String(err)
    })
    // Non-fatal: we still have pass 1 result
  }
  return { text: pass1Response, aborted: false }
}

async function scanDeadlinesInBackground(
  docId: string,
  modelName: string,
  win: BrowserWindow
): Promise<void> {
  // Eigener Scope ('deadlines'): laeuft nicht mehr im abgelaufenen Analyse-Lauf
  // und wird beim Fensterschliessen / einer neuen Suche sauber abgebrochen.
  // Kurz warten und interaktiven Folge-Analysen/Chats Vorrang lassen.
  try {
    await new Promise((r) => setTimeout(r, 500))
    while (hasForegroundStreams()) {
      await waitForIdleForegroundStreams()
      await new Promise((r) => setTimeout(r, 150))
    }
    await withRun('deadlines', randomUUID(), async () => {
      const result = await scanDeadlines(docId, modelName)
      if (!win.isDestroyed()) {
        win.webContents.send('deadlines:updated', {
          documentId: docId,
          count: result.deadlines.length,
          ok: result.ok
        })
      }
    })
  } catch (err) {
    if (!isAbortError(err)) {
      logger.warn('analysis.service', 'Background deadline scan failed', {
        docId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
}

function persistAnalysis(params: {
  docId: string
  mode: AnalysisMode
  prompt: string
  response: string
  modelName: string
  startTime: number
  aborted: boolean
  notice?: AnalysisNotice
}): AnalysisRunResult {
  const { docId, mode, prompt, response, modelName, startTime, aborted, notice } = params
  const durationMs = Date.now() - startTime
  const id = randomUUID()
  const now = new Date().toISOString()

  let finalResult = response
  const isJsonMode = JSON_MODES.has(mode)
  if (!isJsonMode && notice && notice.chunks > 1) {
    // Der Vorbehalt steht zusaetzlich im Markdown-Text fuer den Export; bei
    // JSON-Modi bleibt der Text reines JSON, die Karte zeigt `notice`.
    finalResult += `

---
*Hinweis: Das Dokument war zu lang für einen Durchgang und wurde in ${notice.chunks} Abschnitten analysiert und anschließend zusammengeführt.*`
    if (notice.truncatedChunks > 0) {
      finalResult += `
*${notice.truncatedChunks} dieser Abschnitte mussten zusätzlich gekürzt werden - dieser Teil des Dokuments wurde nicht gelesen.*`
    }
  }
  if (!isJsonMode && aborted && finalResult.trim().length > 0) {
    finalResult += `

[Analyse vom Nutzer abgebrochen]`
  }

  // Nur speichern, wenn es wirklich etwas anzumerken gibt.
  const hasNotice =
    notice !== undefined && (notice.truncated || notice.chunks > 1 || notice.truncatedChunks > 0)

  const analysisRow: typeof schema.analyses.$inferInsert = {
    id,
    documentId: docId,
    mode,
    prompt,
    result: finalResult,
    structuredResult: null,
    modelUsed: modelName,
    durationMs,
    notice: hasNotice ? JSON.stringify(notice) : null,
    createdAt: now
  }

  // Leere Abbrueche (z.B. Stopp im Warmup oder im ersten Abschnitt) nicht als
  // leere Leiche in die Datenbank schreiben.
  if (!aborted || finalResult.trim().length > 0) {
    const db = getDb()
    db.insert(schema.analyses).values(analysisRow).run()
  }
  return { analysis: analysisRow as Analysis, aborted }
}
