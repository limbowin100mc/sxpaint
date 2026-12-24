// How much of the computer sxpaint may use, so the desktop and other programs
// stay smooth while it works. Everything that keeps the graphics card or the
// processor busy asks here first.
//
// The limits come from the power mode and from what the computer has (see
// shared/power.ts); the main process reads the hardware and keeps the mode
// between launches. When memory runs short the limits go down and whoever
// registered with onPressure drops what it can rebuild.

import { deriveLimits, strainOf, type Hardware, type Limits, type PowerMode, type Strain } from '../../../shared/power'

export type { Hardware, Limits, PowerMode } from '../../../shared/power'

const MB = 1024 * 1024

// Until the main process has answered: a middling computer.
let hardware: Hardware = { gpu: null, videoTotalMB: null, videoFreeMB: null, videoOthersMB: null, cpu: null, threads: 8, memoryMB: 16384, freeMemoryMB: 8192 }
let mode: PowerMode = 'balanced'
/** Shortness of main memory (told by the main process) and of video memory (told by our own count and the card). */
let memoryStrain: Strain = 0
let videoStrain: Strain = 0
let changed: Partial<Limits> = {}
let current: Limits = deriveLimits(mode, hardware)

/** The limits in force now. */
export const limits = (): Limits => current

function refresh(): void {
  current = { ...deriveLimits(mode, hardware, Math.max(memoryStrain, videoStrain) as Strain), ...changed }
  tell()
}

/** Changes single limits until the mode is set again. For tests, and for a render retried after the card gave up. */
export function setLimits(next: Partial<Limits>): void {
  changed = { ...changed, ...next }
  refresh()
}

/** Runs `fn` with slices and video memory cut to `k` of what they are. */
export async function withLess<T>(k: number, fn: () => Promise<T>): Promise<T> {
  const before = changed
  setLimits({ gpuSliceMs: Math.max(1, current.gpuSliceMs * k), videoMB: Math.max(128, Math.round(current.videoMB * k)) })
  try {
    return await fn()
  } finally {
    changed = before
    refresh()
  }
}

// ── The power mode ─────────────────────────────────────────────────────────

/** The mode, what it allows on this computer, and the video memory sxpaint counts as its own. */
export const getPower = (): { mode: PowerMode; limits: Limits; hardware: Hardware; usedMB: number } => ({ mode, limits: current, hardware, usedMB: Math.round(videoUsedMB()) })

/** Changes the mode, now and for later launches. Resolves once it is saved. */
export async function setPower(next: PowerMode): Promise<void> {
  if (!['gentle', 'balanced', 'full'].includes(next)) throw new Error('The power mode must be gentle, balanced or full.')
  mode = next
  changed = {}
  refresh()
  await api()?.setPower?.(next)
}

const listeners = new Set<() => void>()
let telling: ReturnType<typeof setTimeout> | null = null

/** Calls `fn` when the mode, the limits or the memory in use change, a few times a second at most. Returns the unsubscribe. */
export function onPower(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function tell(): void {
  if (telling || !listeners.size) return
  telling = setTimeout(() => {
    telling = null
    for (const fn of listeners) fn()
  }, 150)
}

// ── Reading the computer ───────────────────────────────────────────────────

const api = (): Window['sxpaint'] | undefined => (typeof window === 'undefined' ? undefined : window.sxpaint)

let readAt = 0

/**
 * Asks the main process for the hardware again (what other programs hold of the
 * card changes). Long graphics work calls this as it starts; nothing polls.
 */
export async function readHardware(maxAgeMs = 30_000): Promise<void> {
  const ask = api()?.getPower
  if (!ask || (readAt && Date.now() - readAt < maxAgeMs)) return
  const first = !readAt
  readAt = Date.now()
  try {
    const info = await ask(videoUsedMB())
    // The mode is read once: after that this side is the one that changes it.
    if (first) mode = info.mode
    hardware = info.hardware
    const was = videoStrain
    videoStrain = strainOf(hardware.memoryMB, hardware.memoryMB, hardware.videoFreeMB)
    refresh()
    if (videoStrain > was) press(videoStrain)
  } catch {
    // An answer that doesn't come leaves the careful defaults.
  }
}

// ── Running short ──────────────────────────────────────────────────────────

const relief = new Set<(level: 'low' | 'critical') => void>()

/** `fn` drops caches it can rebuild when memory runs short. Returns the unsubscribe. */
export function onPressure(fn: (level: 'low' | 'critical') => void): () => void {
  relief.add(fn)
  return () => relief.delete(fn)
}

function press(level: Strain): void {
  if (!level) return
  for (const fn of relief) {
    try {
      fn(level === 2 ? 'critical' : 'low')
    } catch (err) {
      console.warn('[power] a cache could not be dropped:', (err as Error).message)
    }
  }
}

/** For the main process's memory watch, and tests. */
export function memoryRunsShort(level: Strain): void {
  const worse = level > memoryStrain
  memoryStrain = level
  refresh()
  if (worse) press(level)
}

// ── Video memory ───────────────────────────────────────────────────────────

const held = new Map<string, number>()
let heldBytes = 0
let over = false

/** Says how many bytes of video memory something holds (0 when it is freed). `id` names it, and calling again replaces it. */
export function holdVideo(id: string, bytes: number): void {
  const had = held.get(id) ?? 0
  if (bytes > 0) held.set(id, bytes)
  else held.delete(id)
  heldBytes += Math.max(0, bytes) - had
  if (heldBytes === 0 && !had) return
  tell()
  const used = videoUsedMB()
  if (used > current.videoMB && !over) {
    over = true
    // After whoever is making the texture has finished with it.
    queueMicrotask(() => press(1))
  } else if (used < current.videoMB * 0.85) over = false
}

/** Video memory held by everything that said so, MB. */
export const videoUsedMB = (): number => heldBytes / MB

/** Whether `bytes` more would still be within the limit. */
export const videoRoom = (bytes: number): boolean => videoUsedMB() + bytes / MB <= current.videoMB

if (api()) {
  void readHardware()
  api()!.onPowerStrain?.((level) => memoryRunsShort(level))
}
