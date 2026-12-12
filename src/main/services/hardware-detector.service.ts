import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import type { GpuInfo, HardwareInfo } from '@shared/types'
import { determineProfile, usableVramGb } from '@shared/hardware-profile'
import { modelForProfile, profileModelSizes } from '@shared/model-catalog'
import { logger } from './logger.service'

const execFileAsync = promisify(execFile)

/**
 * Wo nvidia-smi zu finden ist. Der Treiber legt es normalerweise nach
 * System32 und damit in den PATH - bei aelteren Installationen liegt es aber
 * nur im Programmverzeichnis. Ohne diesen zweiten Pfad faellt die Erkennung
 * auf die Registry zurueck, die den Hersteller nur ueber den Namen raet.
 */
function nvidiaSmiCandidates(): string[] {
  const paths = ['nvidia-smi']
  if (process.platform !== 'win32') return paths
  const systemRoot = process.env.SystemRoot
  const programFiles = process.env.ProgramFiles
  if (systemRoot) paths.push(path.join(systemRoot, 'System32', 'nvidia-smi.exe'))
  if (programFiles) {
    paths.push(path.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'))
  }
  return paths
}

async function runNvidiaSmi(): Promise<string | null> {
  for (const bin of nvidiaSmiCandidates()) {
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
        { encoding: 'utf8', timeout: 5000, windowsHide: true }
      )
      if (stdout.trim()) return stdout.trim()
    } catch {
      // Naechsten Pfad probieren; das Ergebnis wird unten protokolliert.
    }
  }
  return null
}

async function detectNvidiaGpu(): Promise<GpuInfo | null> {
  try {
    const output = await runNvidiaSmi()
    if (!output) return null

    // nvidia-smi gibt EINE ZEILE PRO GPU aus. Frueher wurde die gesamte
    // Ausgabe an Kommas zerlegt - bei einem Laptop mit zwei Karten oder einem
    // Rechner mit zwei GPUs kam dabei die erstbeste heraus, nicht die
    // staerkste. Ollama nimmt aber die groesste.
    const candidates: GpuInfo[] = []
    for (const line of output.split('\n')) {
      const [name, vramStr] = line.split(',').map((part) => part.trim())
      const vramMb = Number.parseInt(vramStr ?? '', 10)
      if (!Number.isFinite(vramMb) || vramMb <= 0) continue
      candidates.push({
        name: name || 'NVIDIA GPU',
        vramMb,
        vendor: 'nvidia',
        detectedVia: 'nvidia-smi'
      })
    }
    if (candidates.length === 0) return null

    const gpu = candidates.sort((a, b) => b.vramMb - a.vramMb)[0]
    logger.info('hardware-detector', 'nvidia-smi detected GPU', {
      ...gpu,
      gpuCount: candidates.length
    })
    return gpu
  } catch (err) {
    logger.debug('hardware-detector', 'nvidia-smi probe failed', {
      code: (err as NodeJS.ErrnoException)?.code,
      message: err instanceof Error ? err.message : String(err)
    })
    return null
  }
}

async function detectAmdGpu(): Promise<GpuInfo | null> {
  try {
    const { stdout } = await execFileAsync('rocm-smi', ['--showmeminfo', 'vram', '--csv'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    })
    const output = stdout.trim()
    if (!output) return null
    const lines = output.split(/\r?\n/).slice(1)
    if (lines.length === 0) return null

    // CSV-Format: "device,VRAM Total Memory (B),VRAM Total Used Memory (B)"
    // z.B. "card0,17163091968,536870912" -> Spalte 1 ist Gesamtspeicher in Bytes.
    let bestBytes = 0
    for (const line of lines) {
      const cols = line.split(',').map((c) => c.trim())
      const rawBytes = Number.parseInt(cols[1] ?? '', 10)
      if (Number.isFinite(rawBytes) && rawBytes > bestBytes) {
        bestBytes = rawBytes
      }
    }
    const vramMb = Math.round(bestBytes / (1024 * 1024))
    if (vramMb <= 0) return null
    const gpu: GpuInfo = {
      name: 'AMD GPU',
      vramMb,
      vendor: 'amd',
      detectedVia: 'rocm-smi'
    }
    logger.info('hardware-detector', 'rocm-smi detected GPU', gpu)
    return gpu
  } catch (err) {
    logger.debug('hardware-detector', 'rocm-smi probe failed', {
      code: (err as NodeJS.ErrnoException)?.code,
      message: err instanceof Error ? err.message : String(err)
    })
    return null
  }
}

function detectAppleSiliconGpu(): GpuInfo | null {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return null
  // Apple Silicon nutzt Unified Memory ueber Metal; macOS erlaubt GPU-Allokationen
  // bis ca. 75% des gesamten RAMs.
  const totalRamMb = os.totalmem() / (1024 * 1024)
  const vramMb = Math.round(totalRamMb * 0.75)
  if (vramMb <= 0) return null
  const cpuModel = os.cpus()[0]?.model?.trim() || 'Apple Silicon'
  const gpu: GpuInfo = {
    name: `${cpuModel} (Metal)`,
    vramMb,
    vendor: 'apple',
    detectedVia: 'apple-silicon'
  }
  logger.info('hardware-detector', 'Apple Silicon unified GPU detected', gpu)
  return gpu
}

/**
 * Classify GPU vendor from a device name string.
 */
function classifyGpuVendor(name: string): GpuInfo['vendor'] {
  const nameLower = name.toLowerCase()
  if (
    nameLower.includes('nvidia') ||
    nameLower.includes('geforce') ||
    nameLower.includes('rtx') ||
    nameLower.includes('gtx') ||
    nameLower.includes('quadro')
  ) {
    return 'nvidia'
  }
  if (nameLower.includes('amd') || nameLower.includes('radeon') || nameLower.includes('firepro')) {
    return 'amd'
  }
  if (nameLower.includes('intel') || nameLower.includes('arc')) {
    return 'intel'
  }
  return 'unknown'
}

/**
 * Windows GPU detection via the registry QWORD `HardwareInformation.qwMemorySize`.
 *
 * Why not Win32_VideoController.AdapterRAM? That property is a DWORD (32-bit uint)
 * which caps at ~4.29 GB - a 12/24 GB GPU shows as 4 GB. Microsoft deprecated it
 * years ago. The registry value is a QWORD (64-bit) and reports the real VRAM.
 *
 * Registry path:
 *   HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\NNNN
 * where NNNN are numeric subkeys per installed display adapter.
 */
async function detectWindowsGpuViaPowerShell(): Promise<GpuInfo | null> {
  if (process.platform !== 'win32') return null
  try {
    // Alle Grafikadapter einsammeln (inkl. REG_BINARY-Konvertierung fuer aeltere
    // Treiber), damit bei Dual-GPU-Laptops diskrete NVIDIA/AMD-Karten gegenueber
    // einer Intel-/APU-iGPU mit grossem Shared-RAM bevorzugt werden koennen.
    const script = `
$path = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'
$gpus = @(Get-ChildItem $path -ErrorAction SilentlyContinue |
  ForEach-Object {
    $p = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
    if ($p -and $p.DriverDesc) {
      $raw = $p.'HardwareInformation.qwMemorySize'
      if ($null -eq $raw) { $raw = $p.'HardwareInformation.MemorySize' }
      $bytes = 0L
      if ($raw -is [byte[]]) {
        if ($raw.Length -ge 8) { $bytes = [System.BitConverter]::ToInt64($raw, 0) }
        elseif ($raw.Length -ge 4) { $bytes = [int64][System.BitConverter]::ToUInt32($raw, 0) }
      } elseif ($null -ne $raw) {
        try { $bytes = [int64]$raw } catch { $bytes = 0L }
      }
      if ($bytes -gt 0) {
        [PSCustomObject]@{
          Name = [string]$p.DriverDesc
          VramBytes = $bytes
        }
      }
    }
  })
if ($gpus.Count -eq 0) {
  $gpus = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
    Where-Object { $_.AdapterRAM -gt 0 } |
    ForEach-Object {
      [PSCustomObject]@{
        Name = [string]$_.Name
        VramBytes = [int64]$_.AdapterRAM
      }
    })
}
if ($gpus.Count -gt 0) {
  $gpus | ConvertTo-Json -Compress
}
`.trim()

    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 10000, windowsHide: true }
    )
    const output = stdout.trim()

    if (!output) return null

    const rawParsed = JSON.parse(output) as
      | { Name?: string; VramBytes?: number }
      | Array<{ Name?: string; VramBytes?: number }>
    const entries = Array.isArray(rawParsed) ? rawParsed : [rawParsed]

    const candidates: GpuInfo[] = []
    for (const entry of entries) {
      const name = entry.Name?.trim() || 'Unknown GPU'
      const vramBytes = Number(entry.VramBytes ?? 0)
      const vramMb = Math.round(vramBytes / (1024 * 1024))
      if (!Number.isFinite(vramMb) || vramMb <= 0) continue
      candidates.push({
        name,
        vramMb,
        vendor: classifyGpuVendor(name),
        detectedVia: 'windows-registry'
      })
    }
    if (candidates.length === 0) return null

    // Erst nach nutzbarem VRAM (diskrete NVIDIA/AMD vor iGPU/Intel), dann Roh-VRAM.
    candidates.sort((a, b) => {
      const diffUsable = usableVramGb(b) - usableVramGb(a)
      if (diffUsable !== 0) return diffUsable
      return b.vramMb - a.vramMb
    })
    const gpu = candidates[0]
    logger.info('hardware-detector', 'Windows registry detected GPU', {
      ...gpu,
      gpuCount: candidates.length
    })
    return gpu
  } catch (err) {
    logger.debug('hardware-detector', 'Windows GPU probe failed', {
      code: (err as NodeJS.ErrnoException)?.code,
      message: err instanceof Error ? err.message : String(err)
    })
    return null
  }
}

async function detectGpu(): Promise<GpuInfo | null> {
  return (
    detectAppleSiliconGpu() ||
    (await detectNvidiaGpu()) ||
    (await detectAmdGpu()) ||
    (await detectWindowsGpuViaPowerShell())
  )
}

// GPU + CPU-Modell aendern sich zur Laufzeit nicht -> einmal erkennen und cachen.
// In-Flight-Promise mitcachen, damit parallele Starts (Wizard + Metrics-Poll)
// nicht mehrfach PowerShell/nvidia-smi spawnen.
let cachedGpuPromise: Promise<GpuInfo | null> | null = null
function detectGpuCached(): Promise<GpuInfo | null> {
  if (!cachedGpuPromise) {
    cachedGpuPromise = detectGpu()
  }
  return cachedGpuPromise
}

export async function detectHardware(): Promise<HardwareInfo> {
  const cpus = os.cpus()
  const totalRam = os.totalmem()
  const freeRam = os.freemem()
  const totalGb = Math.round((totalRam / (1024 * 1024 * 1024)) * 10) / 10
  const freeGb = Math.round((freeRam / (1024 * 1024 * 1024)) * 10) / 10

  // cpus.length = logical CPUs (including hyperthreading).
  // For "threads" use the same. For a physical-core estimate divide by 2 as a
  // rough heuristic (can't detect hyperthreading reliably from Node).
  const logicalCpus = cpus.length
  const threads = logicalCpus

  const gpu = await detectGpuCached()
  // Zaehlt nur, was Ollama auch benutzen kann - und nur, wenn die Zahl
  // ueberhaupt plausibel ist.
  const vramGb = usableVramGb(gpu)
  const profile = determineProfile({ ramGb: totalGb, vramGb }, profileModelSizes())

  const info: HardwareInfo = {
    cpu: {
      model: cpus[0]?.model || 'Unknown',
      logicalCpus,
      threads
    },
    ram: { totalGb, freeGb },
    gpu,
    os: {
      platform: process.platform,
      version: os.release(),
      arch: os.arch()
    },
    profile,
    recommendedModel: modelForProfile(profile)
  }

  logger.info('hardware-detector', 'Hardware detected', {
    profile,
    ramGb: totalGb,
    vramGb: Math.round(vramGb * 10) / 10,
    logicalCpus,
    hasGpu: !!gpu,
    gpuVendor: gpu?.vendor
  })

  return info
}
