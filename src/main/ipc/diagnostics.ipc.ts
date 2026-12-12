import { ipcMain, shell, dialog, BrowserWindow, clipboard } from 'electron'
import { writeFile } from 'fs/promises'
import { createDiagnosticReport } from '../services/diagnostics.service'
import { logger } from '../services/logger.service'
import { githubIssueUrl } from '@shared/diagnostic-report'

const SOURCE = 'diagnostics.ipc'

/** Das Repo, in dem Berichte landen. Geoeffnet wird es nur auf Klick. */
const REPO_URL = 'https://github.com/haZiinstinct/DoZii'

export function registerDiagnosticsIpc(): void {
  ipcMain.handle('diagnostics:create', async () => {
    try {
      return await createDiagnosticReport()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(SOURCE, 'Diagnosebericht fehlgeschlagen', { error: message })
      // Auch ein gescheiterter Bericht ist ein Bericht - der Fehler selbst
      // ist die interessanteste Information darin.
      return `DoZii - Diagnosebericht konnte nicht vollstaendig erstellt werden.\n\nFehler: ${message}`
    }
  })

  ipcMain.handle('diagnostics:copy', async (_event, report: unknown) => {
    if (typeof report !== 'string' || report.length === 0 || report.length > 200_000) return false
    clipboard.writeText(report)
    return true
  })

  ipcMain.handle('diagnostics:save', async (event, report: unknown) => {
    if (typeof report !== 'string' || report.length === 0 || report.length > 200_000) return null
    const targetWin =
      BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!targetWin || targetWin.isDestroyed()) return null
    const stamp = new Date().toISOString().slice(0, 10)
    const result = await dialog.showSaveDialog(targetWin, {
      defaultPath: `dozii-diagnose-${stamp}.txt`,
      filters: [{ name: 'Textdatei', extensions: ['txt'] }]
    })
    if (result.canceled || !result.filePath) return null
    try {
      await writeFile(result.filePath, report, 'utf8')
      logger.info(SOURCE, 'Diagnosebericht gespeichert')
      return result.filePath
    } catch (err) {
      logger.error(SOURCE, 'Diagnosebericht konnte nicht gespeichert werden', {
        error: err instanceof Error ? err.message : String(err)
      })
      return null
    }
  })

  ipcMain.handle('diagnostics:report', async (_event, report: unknown) => {
    if (typeof report !== 'string' || report.length === 0 || report.length > 200_000) return false
    try {
      // Erst hier verlaesst etwas den Rechner - und nur, weil der Nutzer
      // geklickt hat, nachdem er den Bericht gelesen hat.
      await shell.openExternal(githubIssueUrl(REPO_URL, report))
      return true
    } catch (err) {
      logger.warn(SOURCE, 'GitHub-Issue konnte nicht geoeffnet werden', {
        error: err instanceof Error ? err.message : String(err)
      })
      return false
    }
  })
}
