// The power mode (kept between launches), what the computer has, and how
// politely the programs sxpaint starts run beside everything else.

import { app, ipcMain, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { constants, cpus, freemem, setPriority, totalmem } from 'node:os'
import { join } from 'node:path'
import { deriveLimits, isPowerMode, strainOf, type Hardware, type PowerInfo, type PowerMode, type Strain } from '../shared/power'

const MB = 1024 * 1024
/** Reading the card starts a small program, so its answer is kept this long. */
const VIDEO_MAX_AGE = 60_000
/** Free memory is one system call; looking this often costs nothing. */
const WATCH_MS = 4000

const settingsPath = (): string => join(app.getPath('userData'), 'power.json')

let mode: PowerMode | null = null

/** The mode in force. Read from disk once. */
export function powerMode(): PowerMode {
  if (mode) return mode
  try {
    const saved = (JSON.parse(readFileSync(settingsPath(), 'utf8')) as { mode?: unknown }).mode
    mode = isPowerMode(saved) ? saved : 'balanced'
  } catch {
    mode = 'balanced'
  }
  return mode
}

async function setPowerMode(next: PowerMode): Promise<void> {
  if (!isPowerMode(next)) throw new Error('The power mode must be gentle, balanced or full.')
  mode = next
  for (const pid of children) nice(pid)
  await mkdir(app.getPath('userData'), { recursive: true })
  await writeFile(settingsPath(), JSON.stringify({ mode: next }))
}

// ── Programs sxpaint starts ────────────────────────────────────────────────

const children = new Set<number>()

function nice(pid: number): void {
  try {
    setPriority(pid, powerMode() === 'full' ? constants.priority.PRIORITY_NORMAL : constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    // Already gone, or not ours to change: it runs as it is.
    children.delete(pid)
  }
}

/** Runs a heavy program below everything else, except in full mode; the mode can change while it runs. */
export function beNice(child: { pid?: number; once(event: 'exit', fn: () => void): unknown }): void {
  const pid = child.pid
  if (!pid) return
  children.add(pid)
  nice(pid)
  child.once('exit', () => children.delete(pid))
}

/** The processor and memory, which cost nothing to read. */
function basics(): Pick<Hardware, 'cpu' | 'threads' | 'memoryMB' | 'freeMemoryMB'> {
  const all = cpus()
  return { cpu: all[0]?.model.trim() || null, threads: all.length || 1, memoryMB: Math.round(totalmem() / MB), freeMemoryMB: Math.round(freemem() / MB) }
}

/** Threads a heavy program may use now. */
export function heavyThreads(): number {
  return deriveLimits(powerMode(), { gpu: null, videoTotalMB: null, videoFreeMB: null, videoOthersMB: null, ...basics() }).cpuThreads
}

// ── The graphics card ──────────────────────────────────────────────────────

interface Video {
  gpu: string | null
  totalMB: number | null
  /** Null when this card's driver doesn't say. */
  usedMB: number | null
}

let video: { at: number; value: Promise<Video> } | null = null

const run = (exe: string, args: string[]): Promise<string> =>
  new Promise((resolve) => execFile(exe, args, { timeout: 4000, windowsHide: true }, (err, out) => resolve(err ? '' : String(out))))

async function readVideo(): Promise<Video> {
  const system = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32')
  const smi = join(system, 'nvidia-smi.exe')
  if (existsSync(smi)) {
    const out = await run(smi, ['--query-gpu=name,memory.total,memory.used', '--format=csv,noheader,nounits'])
    const cards = out.split(/\r?\n/).map((l) => l.split(',').map((v) => v.trim())).filter((c) => c.length === 3 && Number(c[1]) > 0)
    // Two cards: the page draws on the big one (powerPreference: high-performance).
    const best = cards.sort((a, b) => Number(b[1]) - Number(a[1]))[0]
    if (best) return { gpu: best[0], totalMB: Number(best[1]), usedMB: Number(best[2]) }
  }
  // Every driver writes its card's memory size here; how much is in use, only NVIDIA's tool says cheaply.
  const reg = join(system, 'reg.exe')
  const key = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'
  const out = await run(reg, ['query', key, '/s', '/v', 'HardwareInformation.qwMemorySize'])
  let totalMB = 0, card = '', path = ''
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('HKEY')) path = line.trim()
    const m = /qwMemorySize\s+REG_QWORD\s+0x([0-9a-f]+)/i.exec(line)
    const size = m ? Math.round(parseInt(m[1], 16) / MB) : 0
    if (size > totalMB) [totalMB, card] = [size, path]
  }
  const name = card ? /DriverDesc\s+REG_SZ\s+(.+)/.exec(await run(reg, ['query', card, '/v', 'DriverDesc'])) : null
  return { gpu: name?.[1].trim() ?? null, totalMB: totalMB || null, usedMB: null }
}

function videoNow(): Promise<Video> {
  if (!video || Date.now() - video.at > VIDEO_MAX_AGE) video = { at: Date.now(), value: readVideo().catch(() => ({ gpu: null, totalMB: null, usedMB: null })) }
  return video.value
}

/** `oursMB`: what the renderer counts as its own of the card's memory. */
async function hardware(oursMB: number): Promise<Hardware> {
  const v = await videoNow()
  const known = v.totalMB !== null && v.usedMB !== null
  return {
    gpu: v.gpu, videoTotalMB: v.totalMB,
    videoFreeMB: known ? Math.max(0, v.totalMB! - v.usedMB!) : null,
    videoOthersMB: known ? Math.max(0, Math.round(v.usedMB! - oursMB)) : null,
    ...basics()
  }
}

/** Tells the page when free memory runs low, and when it is fine again. */
function watchMemory(getWindow: () => BrowserWindow | null): void {
  let last: Strain = 0
  setInterval(() => {
    const { memoryMB, freeMemoryMB } = { memoryMB: totalmem() / MB, freeMemoryMB: freemem() / MB }
    const now = strainOf(memoryMB, freeMemoryMB, null)
    if (now === last) return
    last = now
    getWindow()?.webContents.send('power:strain', now)
  }, WATCH_MS).unref()
}

export function registerPowerIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle('power:get', async (_e, oursMB?: number): Promise<PowerInfo> => ({ mode: powerMode(), hardware: await hardware(Number(oursMB) || 0) }))
  ipcMain.handle('power:set', (_e, next: PowerMode) => setPowerMode(next))
  watchMemory(getWindow)
}
