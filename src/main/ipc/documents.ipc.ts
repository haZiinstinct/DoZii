import { ipcMain, dialog, BrowserWindow } from 'electron'
import { readdir, stat } from 'fs/promises'
import { join, extname, resolve } from 'path'
import {
  importDocument,
  importTextDocument,
  listDocumentSummaries,
  searchDocuments,
  getDocumentById,
  deleteDocument,
  reImportDocument
} from '../services/document-store.service'
import { generateFirstImpression, getFirstImpression } from '../services/first-impression.service'
import {
  hasForegroundStreams,
  waitForIdleForegroundStreams
} from '../services/ollama-client.service'
import { resolveActiveModel } from '../services/model-resolver.service'
import { logger } from '../services/logger.service'
import { SUPPORTED_EXTENSION_SET, DIALOG_EXTENSIONS } from '@shared/file-types'
import { MAX_TEXT_IMPORT_CHARS } from '../config/constants'
import { isValidId } from './_validators'
import type { TextImportPayload } from '@shared/types'

/**
 * Ersteindruck direkt nach dem Import erzeugen - im Hintergrund, damit der
 * Import nicht darauf wartet. Er traegt den Ein-Klick-Flow: ohne ihn weiss die
 * App nicht, welcher Analyse-Modus zum Dokument passt.
 *
 * Fehler sind hier nie fatal - im schlimmsten Fall gibt es eben keinen
 * Ersteindruck und der Nutzer waehlt den Modus selbst.
 */
/**
 * Sequenzielle Warteschlange fuer Hintergrund-Ersteindruecke: beim Ordner-Import
 * werden sonst 20 Ollama-Requests gleichzeitig losgetreten und blockieren
 * den eigentlichen Analyse-Start.
 */
let impressionQueue: Promise<void> = Promise.resolve()

function generateFirstImpressionInBackground(documentId: string, win: BrowserWindow | null): void {
  impressionQueue = impressionQueue
    .then(async () => {
      // Interaktive Analysen/Chats haben immer Vorrang auf der GPU.
      while (hasForegroundStreams()) {
        await waitForIdleForegroundStreams()
        await new Promise((r) => setTimeout(r, 150))
      }
      const resolution = await resolveActiveModel()
      if (resolution.kind !== 'ok') {
        logger.info('documents.ipc', 'Kein Modell fuer den Ersteindruck verfuegbar', {
          documentId,
          reason: resolution.kind
        })
        return
      }
      const impression = await generateFirstImpression(documentId, resolution.model)
      if (impression && win && !win.isDestroyed()) {
        win.webContents.send('documents:firstImpression', impression)
      }
    })
    .catch((err) => {
      logger.warn('documents.ipc', 'Ersteindruck fehlgeschlagen', {
        documentId,
        error: err instanceof Error ? err.message : String(err)
      })
    })
}

function notifyDeadlinesUpdated(documentId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('deadlines:updated', { documentId })
    }
  }
}

export function registerDocumentsIpc(): void {
  ipcMain.handle('documents:openDialog', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return []
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Dokumente', extensions: [...DIALOG_EXTENSIONS] }]
    })
    return result.canceled ? [] : result.filePaths
  })

  // Bulk import: shallow scan, non-recursive.
  // Gibt `null` bei Abbruch zurueck (unterscheidbar von leerem Ordner `[]`).
  ipcMain.handle('documents:openDirectoryDialog', async (event): Promise<string[] | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null

    const dir = result.filePaths[0]
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      const files = entries
        .filter((e) => e.isFile())
        .map((e) => join(dir, e.name))
        .filter((p) => SUPPORTED_EXTENSION_SET.has(extname(p).toLowerCase()))
      logger.info('documents.ipc', 'Directory scan for bulk import', {
        totalEntries: entries.length,
        matchedFiles: files.length
      })
      return files
    } catch (err) {
      logger.error('documents.ipc', 'Directory scan failed', {
        error: err instanceof Error ? err.message : String(err)
      })
      return []
    }
  })

  ipcMain.handle('documents:import', async (event, filePath: string) => {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new Error('Ungültiger Dateipfad')
    }
    // Defensiv normalisieren und sicherstellen, dass es eine echte Datei ist -
    // der Pfad kommt aus dem Renderer (Dialog oder Drag&Drop).
    const normalizedPath = resolve(filePath)
    const fileInfo = await stat(normalizedPath).catch(() => null)
    if (!fileInfo || !fileInfo.isFile()) {
      throw new Error('Datei nicht gefunden oder kein regulärer Dateityp')
    }

    const ext = extname(normalizedPath).toLowerCase()
    logger.info('documents.ipc', 'Importing document', { ext, fileSize: fileInfo.size })
    // Bei gescannten PDFs laeuft OCR ueber viele Seiten - der Renderer bekommt
    // Zwischenstaende, damit der Import nicht wie ein Haenger aussieht.
    const win = BrowserWindow.fromWebContents(event.sender)
    const onProgress = (page: number, total: number): void => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('documents:importProgress', { page, total })
      }
    }
    try {
      const doc = await importDocument(normalizedPath, onProgress)

      logger.info('documents.ipc', 'Document imported', {
        id: doc.id,
        ext,
        wordCount: doc.wordCount,
        pageCount: doc.pageCount
      })
      generateFirstImpressionInBackground(doc.id, win)
      return doc
    } catch (err) {
      logger.error('documents.ipc', 'Document import failed', {
        ext,
        error: err instanceof Error ? err.message : String(err)
      })
      throw err
    }
  })

  // Direkt eingefuegter Text - fuer alles, was aus einem Portal oder einer
  // Mail kopiert wurde und gar nicht erst als Datei existiert.
  ipcMain.handle('documents:importText', async (event, payload: TextImportPayload) => {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Ungueltige Eingabe: kein Text uebergeben.')
    }
    const text = typeof payload.text === 'string' ? payload.text : ''
    if (text.trim().length === 0) {
      throw new Error('Der eingefuegte Text ist leer.')
    }
    if (text.length > MAX_TEXT_IMPORT_CHARS) {
      throw new Error(
        `Der Text ist zu lang (${text.length} Zeichen, erlaubt sind ${MAX_TEXT_IMPORT_CHARS}). ` +
          'Bitte kuerzen oder als Datei importieren.'
      )
    }
    const title = typeof payload.title === 'string' ? payload.title.slice(0, 200) : undefined
    const doc = await importTextDocument({ text, title })
    generateFirstImpressionInBackground(doc.id, BrowserWindow.fromWebContents(event.sender))
    return doc
  })

  ipcMain.handle('documents:getAll', () => {
    return listDocumentSummaries()
  })

  ipcMain.handle('documents:search', (_event, query: string) => {
    if (typeof query !== 'string') return listDocumentSummaries()
    return searchDocuments(query.slice(0, 200))
  })

  ipcMain.handle('documents:getById', (_event, id: string) => {
    if (!isValidId(id)) return undefined
    return getDocumentById(id)
  })

  ipcMain.handle('documents:delete', async (_event, id: string) => {
    if (!isValidId(id)) throw new Error('Ungültige Dokument-ID')
    logger.info('documents.ipc', 'Deleting document', { id })
    await deleteDocument(id)
    notifyDeadlinesUpdated(id)
  })

  ipcMain.handle('documents:getFirstImpression', (_event, id: string) => {
    if (!isValidId(id)) return null
    return getFirstImpression(id)
  })

  ipcMain.handle('documents:generateFirstImpression', async (_event, id: string) => {
    if (!isValidId(id)) return null
    const resolution = await resolveActiveModel()
    if (resolution.kind !== 'ok') {
      logger.warn('documents.ipc', 'First impression requested but no model available', {
        id,
        reason: resolution.kind
      })
      return null
    }
    return generateFirstImpression(id, resolution.model)
  })

  ipcMain.handle('documents:reImport', async (event, id: string) => {
    if (!isValidId(id)) return { ok: false, error: 'Ungültige Dokument-ID' }
    logger.info('documents.ipc', 'Re-importing document', { id })
    const win = BrowserWindow.fromWebContents(event.sender)
    const onProgress = (page: number, total: number): void => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('documents:importProgress', { page, total })
      }
    }
    try {
      const doc = await reImportDocument(id, onProgress)
      notifyDeadlinesUpdated(id)
      generateFirstImpressionInBackground(doc.id, win)
      return { ok: true, doc }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Re-Import fehlgeschlagen'
      logger.error('documents.ipc', 'Re-import failed', {
        id,
        error: message
      })
      return { ok: false, error: message }
    }
  })
}
