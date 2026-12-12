import { BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import { freemem } from 'os'
import { eq, asc, sql } from 'drizzle-orm'
import type { Message } from 'ollama'
import { getDb, schema } from '../db'
import { getDocumentById } from './document-store.service'
import { isAbortError, showModel, streamConversation, warmupModel } from './ollama-client.service'
import { getModelContextLimit } from './context-window.service'
import { estimateTokens, fitTextToTokenBudget } from '../prompts/token-budget'
import { createFence } from '../prompts/document-fence'
import { pickNumCtx } from '@shared/context-window-calc'
import { DOC_TOKEN_BUDGET, MAX_HISTORY_CHARS, RESPONSE_RESERVE_TOKENS } from '../config/constants'
import { logger } from './logger.service'
import { getSettings } from './settings.service'
import { englishNameFor } from '@shared/languages'
import type { ChatMessage } from '@shared/types'

/** Antwortsprache = UI-Sprache; de hat einen eigenen Prompt, alle anderen den englischen. */
export function buildSystemPrompt(documentText: string, language: string): string {
  const answerIn = englishNameFor(language)
  const fence = createFence(documentText)
  return language === 'de'
    ? `Du bist ein hilfreicher Dokumentenassistent für DoZii. Der Nutzer hat dir ein Dokument gegeben und stellt dir Fragen dazu. Antworte präzise und hilfreich auf Deutsch. Beziehe dich, wenn möglich, auf konkrete Stellen im Dokument.

${fence.rule('de')}

${fence.wrap(documentText)}`
    : `You are a helpful document assistant for DoZii. The user has given you a document and is asking questions about it. Answer precisely and helpfully in ${answerIn}, even if the document is written in another language. Reference specific parts of the document when possible.

${fence.rule('en')}

${fence.wrap(documentText, 'DOCUMENT')}`
}

export function getChatHistory(documentId: string): ChatMessage[] {
  const db = getDb()
  return db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.documentId, documentId))
    .orderBy(asc(schema.chatMessages.createdAt), asc(sql`rowid`))
    .all() as ChatMessage[]
}

export function clearChatHistory(documentId: string): void {
  const db = getDb()
  db.delete(schema.chatMessages).where(eq(schema.chatMessages.documentId, documentId)).run()
  logger.info('chat.service', 'Chat history cleared', { documentId })
}

/**
 * Speichert Frage und Antwort atomar in einer Transaktion. Der Zeitstempel
 * der Antwort liegt garantiert mindestens 1 ms hinter der Frage, damit die
 * Reihenfolge auch ohne rowid eindeutig bleibt.
 */
function saveMessagePair(
  documentId: string,
  userContent: string,
  assistantContent: string,
  model: string
): ChatMessage {
  const db = getDb()
  const nowMs = Date.now()
  const userRow: typeof schema.chatMessages.$inferInsert = {
    id: randomUUID(),
    documentId,
    role: 'user',
    content: userContent,
    modelUsed: null,
    createdAt: new Date(nowMs).toISOString()
  }
  const assistantRow: typeof schema.chatMessages.$inferInsert = {
    id: randomUUID(),
    documentId,
    role: 'assistant',
    content: assistantContent,
    modelUsed: model,
    createdAt: new Date(nowMs + 1).toISOString()
  }
  db.transaction((tx) => {
    tx.insert(schema.chatMessages).values(userRow).run()
    tx.insert(schema.chatMessages).values(assistantRow).run()
  })
  return assistantRow as ChatMessage
}

/**
 * Kuerzt den Gespraechsverlauf von vorn, bis er in `maxChars` passt.
 * System-Prompt (Index 0, enthaelt das Dokument) zaehlt bewusst NICHT mit -
 * sonst loeschte jedes Dokument ueber ~7,7 KB die gesamte Chat-Historie.
 * Die neue Nutzerfrage (letzter Eintrag) bleibt ebenfalls immer erhalten.
 *
 * Entfernt wird paarweise (Frage + Antwort). Einzeln geloescht stand sonst
 * eine Antwort ohne ihre Frage am Anfang - zwei assistant-Nachrichten
 * hintereinander bringen kleine Modelle aus dem Tritt.
 */
export function trimHistory(messages: Message[], maxChars: number): void {
  const conversationChars = (): number => {
    let sum = 0
    for (let i = 1; i < messages.length; i++) sum += messages[i].content.length
    return sum
  }
  while (conversationChars() > maxChars && messages.length > 2) {
    const pair = messages[1]?.role === 'user' && messages[2]?.role === 'assistant'
    // Nie die neue Nutzerfrage (letzter Eintrag) entfernen.
    const count = pair && messages.length > 3 ? 2 : 1
    if (1 + count > messages.length - 1) break
    messages.splice(1, count)
  }
}

/**
 * Send a chat message. Saves user + assistant messages atomically AFTER the
 * stream completes (or aborts with partial text), so a failing stream doesn't
 * leave orphaned user messages in the history.
 */
export async function sendChatMessage(
  documentId: string,
  userMessage: string,
  model: string,
  win: BrowserWindow
): Promise<ChatMessage | null> {
  logger.info('chat.service', 'Sending chat message', {
    documentId,
    messageLength: userMessage.length,
    model
  })

  const doc = getDocumentById(documentId)
  if (!doc) {
    logger.error('chat.service', 'Document not found for chat', { documentId })
    throw new Error(`Dokument ${documentId} nicht gefunden`)
  }
  if (!doc.extractedText) {
    throw new Error('Dokument hat keinen extrahierten Text')
  }

  // UI-Sprache, nicht Dokumentsprache: wer DoZii auf Russisch nutzt, will die
  // Antwort zum deutschen Bescheid auf Russisch.
  const settings = getSettings()
  const language = settings.language || 'de'

  // Build message array: system prompt + full persisted history + NEW user message.
  // The new message is NOT persisted yet - we only save it after the stream
  // succeeds so that errors don't leave orphan user messages.
  const fittedDoc = fitTextToTokenBudget(doc.extractedText, DOC_TOKEN_BUDGET)
  if (fittedDoc.truncated) {
    logger.warn('chat.service', 'Document truncated for chat context', {
      documentId,
      textLength: doc.extractedText.length
    })
  }

  const history = getChatHistory(documentId)
  const messages: Message[] = [
    { role: 'system', content: buildSystemPrompt(fittedDoc.text, language) },
    ...history
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content
      })),
    { role: 'user', content: userMessage }
  ]

  trimHistory(messages, MAX_HISTORY_CHARS)

  // Kontextfenster passend zum tatsaechlichen Bedarf waehlen, damit lange
  // Dokumente + Chat-Verlauf nicht still aus dem 8192-Default geschoben werden.
  const promptTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)
  const neededTokens = promptTokens + RESPONSE_RESERVE_TOKENS
  const modelContextLimit = await getModelContextLimit(model, showModel)
  const { numCtx } = pickNumCtx({
    modelContextLimit,
    neededTokens,
    minimumTokens: neededTokens,
    freeRamGb: freemem() / 1024 ** 3,
    autoEnabled: settings.autoContextWindow
  })

  const startTime = Date.now()
  let fullResponse: string
  let aborted: boolean

  try {
    // Warmup mit passendem numCtx: verhindert doppeltes Laden des Modells.
    await warmupModel(model, numCtx)
  } catch (err) {
    if (isAbortError(err)) {
      logger.info('chat.service', 'Chat aborted during model warmup', { documentId })
      return null
    }
    throw err
  }

  try {
    const result = await streamConversation({
      model,
      messages,
      win,
      channel: 'chat:chunk',
      temperature: 0.6,
      numCtx
    })
    fullResponse = result.text
    aborted = result.aborted
  } catch (err) {
    logger.error('chat.service', 'Chat stream failed', {
      documentId,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined
    })
    throw err
  }

  const durationMs = Date.now() - startTime
  logger.info('chat.service', 'Chat message completed', {
    documentId,
    durationMs,
    responseLength: fullResponse.length,
    aborted
  })

  // Abbruch bevor ein einziges Wort ankam -> nichts in die Historie schreiben.
  if (aborted && fullResponse.trim().length === 0) {
    return null
  }

  const contentToSave = aborted ? `${fullResponse}\n\n[Abgebrochen]` : fullResponse
  return saveMessagePair(documentId, userMessage, contentToSave, model)
}
