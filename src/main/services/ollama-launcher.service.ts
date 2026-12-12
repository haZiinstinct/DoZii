import { spawn, execFile, execFileSync } from 'child_process'
import { promisify } from 'util'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { getOllamaUrl } from './ollama-client.service'

const execFileAsync = promisify(execFile)

/** Health-Endpoint der konfigurierten Ollama-Instanz. */
function tagsUrl(): string {
  return new URL('/api/tags', getOllamaUrl()).toString()
}

export interface OllamaInstallation {
  installed: boolean
  binaryPath: string | null
}

/**
 * Detect if Ollama is installed on the system and return the path to the binary.
 * Searches common Windows/macOS/Linux install locations first, then falls back to PATH lookup.
 */
export function detectOllamaInstallation(): OllamaInstallation {
  const candidates: string[] = []

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    candidates.push(
      join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
      join(programFiles, 'Ollama', 'ollama.exe'),
      join(programFilesX86, 'Ollama', 'ollama.exe')
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Ollama.app/Contents/Resources/ollama',
      '/usr/local/bin/ollama',
      '/opt/homebrew/bin/ollama'
    )
  } else {
    // Linux
    candidates.push(
      '/usr/local/bin/ollama',
      '/usr/bin/ollama',
      join(homedir(), '.local', 'bin', 'ollama')
    )
  }

  // Check direct paths
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { installed: true, binaryPath: candidate }
    }
  }

  // Fallback: PATH lookup via `where` (Windows) or `which`
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const output = execFileSync(cmd, ['ollama'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true
    }).trim()
    const firstLine = output.split(/\r?\n/)[0]?.trim()
    if (firstLine && existsSync(firstLine)) {
      return { installed: true, binaryPath: firstLine }
    }
  } catch {
    // not in PATH
  }

  return { installed: false, binaryPath: null }
}

/**
 * PID des Ollama-Servers, den DoZii selbst gestartet hat. Nur DIESEN beendet
 * der Stopp-Knopf - frueher traf `taskkill /IM ollama.exe` jede Instanz im
 * System, auch eine, die der Nutzer selbst betreibt (z. B. fuer andere
 * Programme).
 */
let ownServerPid: number | null = null

async function isOllamaReachableOnce(timeoutMs = 1000): Promise<boolean> {
  try {
    const response = await fetch(tagsUrl(), { signal: AbortSignal.timeout(timeoutMs) })
    return response.ok
  } catch {
    return false
  }
}

async function terminateProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    })
  } else {
    process.kill(-pid, 'SIGTERM')
  }
}

/**
 * Launch the Ollama server as a detached background process.
 * Respects a custom configured OLLAMA_HOST port when non-default.
 * The process is unref'd so it survives the DoZii app exit.
 */
export async function startOllamaServer(): Promise<{
  started: boolean
  error?: string
}> {
  // Bereits erreichbar? Dann keinen doppelten Prozess starten.
  if (await isOllamaReachableOnce(1000)) {
    return { started: true }
  }

  const { installed, binaryPath } = detectOllamaInstallation()
  if (!installed || !binaryPath) {
    return { started: false, error: 'Ollama ist nicht installiert' }
  }

  const configuredUrl = getOllamaUrl()
  const parsedUrl = new URL(configuredUrl)
  const env = { ...process.env }
  if (parsedUrl.host !== 'localhost:11434' && parsedUrl.host !== '127.0.0.1:11434') {
    env.OLLAMA_HOST = parsedUrl.host
  }

  try {
    let spawnError: Error | null = null
    const child = spawn(binaryPath, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env
    })

    // Fehler-Listener VOR unref(), sonst fuehrt ENOENT/EACCES zu uncaughtException.
    child.once('error', (err) => {
      spawnError = err
      if (ownServerPid === child.pid) ownServerPid = null
    })

    child.unref()
    const spawnedPid = child.pid ?? null
    ownServerPid = spawnedPid
    child.once('exit', () => {
      if (ownServerPid === spawnedPid) ownServerPid = null
    })

    // Watchdog: erst "gestartet" melden, wenn der Server wirklich antwortet.
    const reachable = await waitForOllama(15_000, () => spawnError !== null)
    if (spawnError) {
      throw spawnError
    }
    if (!reachable) {
      if (spawnedPid !== null && ownServerPid === spawnedPid) {
        ownServerPid = null
        await terminateProcessTree(spawnedPid).catch(() => {
          /* best effort */
        })
      }
      return {
        started: false,
        error:
          `Ollama wurde gestartet, antwortet aber nicht unter ${configuredUrl} (15s Timeout). ` +
          'Möglicherweise blockiert eine Firewall den Port oder der Start ist fehlgeschlagen.'
      }
    }

    return { started: true }
  } catch (err) {
    return {
      started: false,
      error: err instanceof Error ? err.message : 'Unbekannter Fehler beim Start'
    }
  }
}

/**
 * Stoppt den Ollama-Server, den DoZii selbst gestartet hat (ownServerPid).
 * Ein fremdes Ollama bleibt unberuehrt; die Oberflaeche zeigt dann den Grund.
 */
export async function stopOllamaServer(): Promise<{
  stopped: boolean
  error?: string
}> {
  const pid = ownServerPid
  if (pid === null) {
    return {
      stopped: false,
      error:
        'Dieses Ollama hat DoZii nicht selbst gestartet - es wird deshalb nicht beendet. ' +
        'Beende es dort, wo es gestartet wurde (z. B. über das Ollama-Symbol in der Taskleiste).'
    }
  }
  try {
    await terminateProcessTree(pid)
    ownServerPid = null

    // Give the process a moment to fully exit, then verify
    await new Promise((r) => setTimeout(r, 500))
    const isDown = await waitForOllamaDown(3_000)
    if (!isDown) {
      return { stopped: false, error: `Ollama läuft weiterhin unter ${getOllamaUrl()}` }
    }

    return { stopped: true }
  } catch (err) {
    // Some kill commands exit with non-zero if no matching process was found
    // (e.g. already stopped) - we treat that as success
    const message = err instanceof Error ? err.message : String(err)
    if (
      message.includes('nicht gefunden') ||
      message.includes('not found') ||
      message.includes('no matching') ||
      message.includes('ESRCH')
    ) {
      ownServerPid = null
      return { stopped: true }
    }
    return { stopped: false, error: message }
  }
}

/**
 * Poll the Ollama API until it responds or the timeout expires.
 */
async function waitForOllama(timeoutMs: number, shouldStop?: () => boolean): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (shouldStop?.()) return false
    if (await isOllamaReachableOnce(1000)) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/**
 * Poll the Ollama API until it STOPS responding (process has actually exited)
 * or the timeout expires. Returns true if Ollama is confirmed down.
 */
async function waitForOllamaDown(timeoutMs: number): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      await fetch(tagsUrl(), {
        signal: AbortSignal.timeout(800)
      })
    } catch (err) {
      // Timeout bedeutet nur "Server haengt/ist beschaeftigt", nicht "beendet".
      if (err instanceof Error && err.name === 'TimeoutError') {
        await new Promise((r) => setTimeout(r, 300))
        continue
      }
      // Connection refused / network failure means Ollama is down
      return true
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}
