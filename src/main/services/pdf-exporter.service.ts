import { BrowserWindow, dialog, session, shell } from 'electron'
import { randomUUID } from 'crypto'
import { writeFile } from 'fs/promises'
import { eq } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { getDocumentById } from './document-store.service'
import { logger } from './logger.service'
import { redactText } from '@shared/redaction'
import { modeExportLabel } from '@shared/mode-labels'
import { stripThinking } from '@shared/strip-thinking'

const PDF_RENDER_TIMEOUT_MS = 30_000
const REDACTED_DOC_LABEL = 'Dokument (geschwärzt)'

export interface PdfExportResult {
  ok: boolean
  path?: string
  error?: string
  /** Anzahl geschwaerzter Fundstellen, wenn `redact` aktiv war. */
  redactedCount?: number
  /** Speichern-Dialog abgebrochen - kein Fehler. */
  cancelled?: true
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} (Timeout nach ${ms / 1000}s)`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * Export an analysis result as a PDF. Uses Electron's printToPDF API by
 * rendering a temporary offscreen BrowserWindow backed by an ephemeral
 * in-memory protocol (no 2 MB `data:` URL limit, no temp HTML on disk).
 */
export async function exportAnalysisAsPdf(
  analysisId: string,
  parent: BrowserWindow,
  /**
   * Personenbezogene Daten vor dem Export maskieren. Maskiert Inhalt UND
   * Dateiname/Metadaten, damit auch "Arbeitszeugnis_Max_Mustermann.pdf" nicht
   * ueber Kopfzeile oder Ausgabedateiname durchrutscht.
   */
  redact = false,
  preloadedAnalysis?: typeof schema.analyses.$inferSelect
): Promise<PdfExportResult> {
  const analysis =
    preloadedAnalysis ??
    getDb().select().from(schema.analyses).where(eq(schema.analyses.id, analysisId)).get()

  if (!analysis) {
    return { ok: false, error: 'Analyse nicht gefunden' }
  }

  const doc = getDocumentById(analysis.documentId)
  const rawDocName = doc?.filename ?? 'Unbekanntes Dokument'
  const docName = redact ? REDACTED_DOC_LABEL : rawDocName

  // Ask user where to save
  const saveResult = await dialog.showSaveDialog(parent, {
    title: 'Analyse als PDF speichern',
    defaultPath: buildDefaultFilename(docName, analysis.mode),
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })
  if (saveResult.canceled || !saveResult.filePath) {
    return { ok: false, cancelled: true }
  }

  const cleanedSource = stripThinking(analysis.result)
  const redaction = redact ? redactText(cleanedSource) : null
  const html = buildAnalysisHtml({
    documentName: docName,
    redactedCount: redaction?.spans.length,
    mode: analysis.mode,
    modelUsed: analysis.modelUsed,
    createdAt: analysis.createdAt,
    resultMarkdown: redaction?.text ?? cleanedSource
  })

  // Isolierte In-Memory-Session + eigenes Protokoll: umgeht die 2-MB-Grenze
  // von data:-URLs und schreibt sensible Analyse-Inhalte nie ins Temp-Verzeichnis.
  const partition = `dozii-pdf-${randomUUID()}`
  const pdfSession = session.fromPartition(partition, { cache: false })
  const scheme = 'dozii-pdf'
  pdfSession.protocol.handle(scheme, () => {
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'"
      }
    })
  })

  const pdfWin = new BrowserWindow({
    show: false,
    webPreferences: {
      session: pdfSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      javascript: false,
      offscreen: true
    }
  })
  pdfWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  pdfWin.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${scheme}://`)) {
      event.preventDefault()
    }
  })

  try {
    await withTimeout(
      pdfWin.loadURL(`${scheme}://export/index.html`),
      PDF_RENDER_TIMEOUT_MS,
      'PDF-Vorlage konnte nicht geladen werden'
    )
    const pdfBuffer = await withTimeout(
      pdfWin.webContents.printToPDF({
        pageSize: 'A4',
        printBackground: true,
        margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 }
      }),
      PDF_RENDER_TIMEOUT_MS,
      'PDF-Erzeugung abgebrochen'
    )
    await writeFile(saveResult.filePath, pdfBuffer)
    // Privacy: niemals den vollstaendigen Dateipfad ins Log schreiben.
    logger.info('pdf-exporter', 'PDF exported', {
      analysisId,
      bytes: pdfBuffer.byteLength,
      redactedCount: redaction?.spans.length ?? 0
    })

    // Show in file explorer
    shell.showItemInFolder(saveResult.filePath)

    return {
      ok: true,
      path: saveResult.filePath,
      ...(redaction ? { redactedCount: redaction.spans.length } : {})
    }
  } catch (err) {
    logger.error('pdf-exporter', 'PDF export failed', {
      analysisId,
      error: err instanceof Error ? err.message : String(err)
    })
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'PDF-Export fehlgeschlagen'
    }
  } finally {
    if (!pdfWin.isDestroyed()) pdfWin.destroy()
    try {
      pdfSession.protocol.unhandle(scheme)
    } catch {
      /* best effort */
    }
  }
}

function buildDefaultFilename(docName: string, mode: string): string {
  const safe = docName.replace(/\.[^.]+$/, '').replace(/[^\wäöüÄÖÜß .-]+/g, '_')
  const timestamp = new Date().toISOString().slice(0, 10)
  return `${safe} - ${modeExportLabel(mode)} - ${timestamp}.pdf`
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Very simple markdown -> HTML. We don't pull in a full markdown library
 * here because the bundled analysis output is controlled by our own
 * prompts, and this runs in the main process where adding a dep would
 * bloat the bundle.
 */
function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let inCode = false
  let listMode: 'ul' | 'ol' | null = null

  const closeList = (): void => {
    if (listMode) {
      out.push(`</${listMode}>`)
      listMode = null
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    if (/^```/.test(line)) {
      closeList()
      if (!inCode) {
        out.push('<pre><code>')
        inCode = true
      } else {
        out.push('</code></pre>')
        inCode = false
      }
      continue
    }

    if (inCode) {
      out.push(escapeHtml(line))
      continue
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      closeList()
      out.push('<hr>')
      continue
    }

    // Headings
    if (/^####\s+/.test(line)) {
      closeList()
      out.push(`<h4>${inline(line.replace(/^####\s+/, ''))}</h4>`)
      continue
    }
    if (/^###\s+/.test(line)) {
      closeList()
      out.push(`<h3>${inline(line.replace(/^###\s+/, ''))}</h3>`)
      continue
    }
    if (/^##\s+/.test(line)) {
      closeList()
      out.push(`<h2>${inline(line.replace(/^##\s+/, ''))}</h2>`)
      continue
    }
    if (/^#\s+/.test(line)) {
      closeList()
      out.push(`<h1>${inline(line.replace(/^#\s+/, ''))}</h1>`)
      continue
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      closeList()
      out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`)
      continue
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      if (listMode !== 'ul') {
        closeList()
        out.push('<ul>')
        listMode = 'ul'
      }
      out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ''))}</li>`)
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      if (listMode !== 'ol') {
        closeList()
        out.push('<ol>')
        listMode = 'ol'
      }
      out.push(`<li>${inline(line.replace(/^\s*\d+\.\s+/, ''))}</li>`)
      continue
    }

    closeList()
    if (line.trim() === '') {
      out.push('<br>')
      continue
    }

    out.push(`<p>${inline(line)}</p>`)
  }

  closeList()
  if (inCode) {
    out.push('</code></pre>')
  }

  return out.join('\n')
}

function inline(text: string): string {
  let t = escapeHtml(text)
  // Bold
  t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  // Italic
  t = t.replace(/(^|[^*])\*([^*]+?)\*(?!\*)/g, '$1<em>$2</em>')
  // Inline code
  t = t.replace(/`([^`]+?)`/g, '<code>$1</code>')
  return t
}

interface BuildParams {
  documentName: string
  mode: string
  modelUsed: string
  createdAt: string
  resultMarkdown: string
  /** Gesetzt, wenn geschwaerzt wurde - steht dann sichtbar im Export. */
  redactedCount?: number
}

function buildAnalysisHtml(params: BuildParams): string {
  const { documentName, mode, modelUsed, createdAt, resultMarkdown, redactedCount } = params
  const formatted = new Date(createdAt).toLocaleString('de-DE', {
    dateStyle: 'long',
    timeStyle: 'short'
  })
  // Strip the Strukturierte Daten JSON block for cleaner output
  const cleanMarkdown = resultMarkdown.replace(/##\s*Strukturierte\s*Daten[\s\S]*$/i, '').trim()

  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>DoZii Analyse</title>
<style>
  @page { size: A4; margin: 1.5cm 1.8cm; }
  body {
    font-family: 'Inter', 'Segoe UI', system-ui, sans-serif;
    color: #1a1a1f;
    line-height: 1.6;
    font-size: 11pt;
  }
  header {
    border-bottom: 2px solid #00a8cc;
    padding-bottom: 12pt;
    margin-bottom: 18pt;
  }
  .brand {
    font-family: 'JetBrains Mono', Consolas, monospace;
    font-weight: 700;
    color: #00a8cc;
    font-size: 18pt;
    letter-spacing: 0.5px;
  }
  .mode {
    font-size: 14pt;
    font-weight: 600;
    margin-top: 4pt;
    color: #0a0a0f;
  }
  .meta {
    color: #666;
    font-size: 9pt;
    margin-top: 8pt;
    display: flex;
    flex-wrap: wrap;
    gap: 16pt;
  }
  .meta div strong { color: #333; }
  h1, h2, h3, h4 { color: #0a0a0f; margin-top: 14pt; margin-bottom: 6pt; }
  h2 {
    font-size: 12pt;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: #00a8cc;
    border-bottom: 1px solid #eee;
    padding-bottom: 4pt;
  }
  h3 { font-size: 11pt; }
  p { margin: 4pt 0; }
  ul, ol { margin: 4pt 0 8pt 18pt; }
  li { margin: 2pt 0; }
  blockquote {
    border-left: 3px solid #00a8cc;
    padding: 4pt 10pt;
    margin: 8pt 0;
    background: #f5fafc;
    font-style: italic;
    color: #555;
  }
  code {
    font-family: 'JetBrains Mono', Consolas, monospace;
    background: #f4f4f4;
    padding: 1pt 4pt;
    border-radius: 2pt;
    font-size: 9pt;
  }
  pre {
    background: #f4f4f4;
    border-radius: 4pt;
    padding: 8pt;
    overflow-wrap: break-word;
    white-space: pre-wrap;
  }
  pre code { background: transparent; padding: 0; }
  strong { color: #0a0a0f; }
  footer {
    margin-top: 30pt;
    padding-top: 10pt;
    border-top: 1px solid #eee;
    font-size: 8pt;
    color: #999;
    text-align: center;
  }
</style>
</head>
<body>
<header>
  <div class="brand">DoZii</div>
  <div class="mode">${escapeHtml(modeExportLabel(mode))}</div>
  <div class="meta">
    <div><strong>Dokument:</strong> ${escapeHtml(documentName)}</div>
    <div><strong>Modell:</strong> ${escapeHtml(modelUsed)}</div>
    <div><strong>Erstellt:</strong> ${escapeHtml(formatted)}</div>
    ${
      redactedCount !== undefined
        ? `<div><strong>Geschwärzt:</strong> ${redactedCount} Stelle(n) unkenntlich gemacht</div>`
        : ''
    }
  </div>
</header>
<main>
${renderMarkdown(cleanMarkdown)}
</main>
<footer>
  Erstellt mit DoZii - Lokale Dokumentenanalyse. Kein Datenverkehr nach aussen.
</footer>
</body>
</html>`
}
