import type { Worker } from 'tesseract.js'
import { existsSync } from 'fs'
import { createRequire } from 'module'
import { join } from 'path'
import { app } from 'electron'
import { preprocessImage, type OcrQuality } from './image-preprocessor.service'
import { logger } from './logger.service'

/** Worker nach 3 Minuten Inaktivitaet beenden, um 150-300 MB WASM-RAM freizugeben. */
const WORKER_IDLE_TTL_MS = 3 * 60 * 1000
/** Maximale Startzeit fuer den Tesseract-Worker, damit ein Defekt nie endlos haengt. */
const WORKER_INIT_TIMEOUT_MS = 30_000

const nodeRequire = createRequire(__filename)

/**
 * Loest den Node-Worker-Pfad von tesseract.js explizit auf und nutzt bei
 * gepackten ASAR-Builds die entpackte Kopie in app.asar.unpacked.
 */
function resolveWorkerPath(): string | undefined {
  try {
    const resolved = nodeRequire.resolve('tesseract.js/src/worker-script/node/index.js')
    if (app.isPackaged && resolved.includes('app.asar')) {
      const unpacked = resolved.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked')
      if (existsSync(unpacked)) return unpacked
    }
    return resolved
  } catch (err) {
    logger.warn('ocr.service', 'Konnte tesseract workerPath nicht explizit aufloesen', {
      error: err instanceof Error ? err.message : String(err)
    })
    return undefined
  }
}

// Determine path to bundled traineddata files
function getLangPath(): string {
  // In production, resources are in the app's resources directory
  // In dev, they're in the project's resources directory
  const isDev = !app.isPackaged
  if (isDev) {
    const baseDir = typeof app.getAppPath === 'function' ? app.getAppPath() : process.cwd()
    return join(baseDir, 'resources', 'tesseract')
  }
  return join(process.resourcesPath, 'resources', 'tesseract')
}

export interface OcrResult {
  text: string
  confidence: number
}

// Worker-Wiederverwendung: Worker-Start + Laden der traineddata kostet je
// ~300-500ms. Ein Worker pro Sprachkombination, gecacht, sequenziell per Queue
// geschuetzt (tesseract.js Worker sind nicht reentrant) und nach Leerlauf oder
// beim App-Quit sauber terminiert.
const workers = new Map<string, Promise<Worker>>()
const workerQueues = new Map<string, Promise<void>>()
const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearIdleTimer(langStr: string): void {
  const timer = idleTimers.get(langStr)
  if (timer) {
    clearTimeout(timer)
    idleTimers.delete(langStr)
  }
}

function evictWorker(langStr: string): void {
  clearIdleTimer(langStr)
  const pending = workers.get(langStr)
  workers.delete(langStr)
  if (!pending) return
  void pending
    .then((w) => w.terminate())
    .catch((err) => {
      logger.debug('ocr.service', 'Worker-Evict fehlgeschlagen', {
        langStr,
        error: err instanceof Error ? err.message : String(err)
      })
    })
}

function scheduleIdleCleanup(langStr: string): void {
  clearIdleTimer(langStr)
  const timer = setTimeout(() => {
    idleTimers.delete(langStr)
    logger.debug('ocr.service', 'OCR-Worker wegen Inaktivitaet beendet', { langStr })
    evictWorker(langStr)
  }, WORKER_IDLE_TTL_MS)
  timer.unref()
  idleTimers.set(langStr, timer)
}

async function getWorker(langStr: string): Promise<Worker> {
  clearIdleTimer(langStr)
  let workerPromise = workers.get(langStr)
  if (!workerPromise) {
    // Lazy-Import: tesseract.js wird erst beim ersten Bild geladen, nicht beim App-Start.
    const workerPath = resolveWorkerPath()
    workerPromise = new Promise<Worker>((resolveWorker, rejectWorker) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        rejectWorker(new Error('Texterkennung (OCR-Worker) konnte nicht rechtzeitig starten.'))
      }, WORKER_INIT_TIMEOUT_MS)
      timer.unref()

      import('tesseract.js')
        .then(({ createWorker, OEM }) =>
          createWorker(langStr, OEM.LSTM_ONLY, {
            langPath: getLangPath(),
            ...(workerPath ? { workerPath } : {}),
            // Die gebuendelten Sprachdaten unter resources/tesseract sind unkomprimierte
            // .traineddata-Dateien; tesseract.js v7 sucht sonst nach *.traineddata.gz (ENOENT).
            gzip: false,
            cacheMethod: 'none', // Don't try to fetch from CDN
            errorHandler: (err: unknown) => {
              const message = err instanceof Error ? err.message : String(err)
              logger.error('ocr.service', 'OCR-Worker Fehler', { langStr, error: message })
              if (!settled) {
                settled = true
                clearTimeout(timer)
                rejectWorker(err instanceof Error ? err : new Error(message))
              } else {
                evictWorker(langStr)
              }
            }
          })
        )
        .then((worker) => {
          if (settled) {
            void worker.terminate().catch(() => {})
            return
          }
          settled = true
          clearTimeout(timer)
          resolveWorker(worker)
        })
        .catch((err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          rejectWorker(err)
        })
    })
    workers.set(langStr, workerPromise)
    // Bei Init-Fehler nicht den kaputten Promise cachen
    workerPromise.catch(() => {
      if (workers.get(langStr) === workerPromise) workers.delete(langStr)
    })
  }
  return workerPromise
}

function serializeForLang<T>(langStr: string, task: () => Promise<T>): Promise<T> {
  const prev = workerQueues.get(langStr) ?? Promise.resolve()
  const next = prev.then(task, task)
  const settled = next.then(
    () => undefined,
    () => undefined
  )
  workerQueues.set(langStr, settled)
  void settled.finally(() => {
    if (workerQueues.get(langStr) === settled) {
      workerQueues.delete(langStr)
    }
  })
  return next
}

export async function recognizeImage(
  filePath: string | Buffer,
  languages: string[] = ['deu', 'eng'],
  quality: OcrQuality = 'balanced'
): Promise<OcrResult> {
  // Leere/unbekannte Sprachliste darf den Worker nicht mit "" starten lassen.
  const langStr = languages.length > 0 ? languages.join('+') : 'deu+eng'
  // Vorverarbeitung kann parallel laufen; nur worker.recognize() muss seriell sein.
  const imageBuffer = await preprocessImage(filePath, quality)

  return serializeForLang(langStr, async () => {
    const worker = await getWorker(langStr)
    try {
      const {
        data: { text, confidence }
      } = await worker.recognize(imageBuffer)
      scheduleIdleCleanup(langStr)
      return {
        text: text.trim(),
        confidence
      }
    } catch (err) {
      // Defekten WASM-Worker sofort verwerfen, damit der naechste Lauf frisch startet.
      evictWorker(langStr)
      throw err
    }
  })
}

/** Beim App-Quit alle OCR-Worker sauber beenden. */
export async function shutdownOcr(): Promise<void> {
  for (const timer of idleTimers.values()) clearTimeout(timer)
  idleTimers.clear()
  const pending = [...workers.values()]
  workers.clear()
  workerQueues.clear()
  await Promise.all(
    pending.map((p) =>
      p
        .then((w) => w.terminate())
        .catch((err) =>
          logger.warn('ocr.service', 'Worker-Terminate fehlgeschlagen', {
            error: err instanceof Error ? err.message : String(err)
          })
        )
    )
  )
}
