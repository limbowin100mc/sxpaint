// How much of the computer sxpaint may use, worked out from what the computer
// has. Shared by the main process (priorities, threads of other programs it
// starts) and the renderer (three/resources.ts, which everything else asks).

/** gentle: other programs come first. balanced: the default. full: as fast as it goes. */
export type PowerMode = 'gentle' | 'balanced' | 'full'

export const POWER_MODES: readonly PowerMode[] = ['gentle', 'balanced', 'full']

export interface Limits {
  mode: PowerMode
  /** Longest stretch of graphics work before the desktop gets a turn, ms. */
  gpuSliceMs: number
  /** Share of the time the graphics card is left free between slices, 0..1. */
  gpuRest: number
  /** Threads heavy processor work may use. */
  cpuThreads: number
  /** Video memory sxpaint may fill with its own textures and targets, MB. */
  videoMB: number
  /** Largest single texture, px. */
  maxTexture: number
  /** Most triangles raised detail may add to one scene. */
  maxTriangles: number
}

/** What the computer has. Null where Windows or the driver doesn't say. */
export interface Hardware {
  gpu: string | null
  /** The card's own memory, MB. */
  videoTotalMB: number | null
  /** What all programs together left free of it when it was last read, MB. */
  videoFreeMB: number | null
  /** What other programs held of it then, MB. */
  videoOthersMB: number | null
  cpu: string | null
  /** Processor threads (two a core on most). */
  threads: number
  memoryMB: number
  freeMemoryMB: number
}

/** How short memory is: 0 fine, 1 low, 2 nearly out. */
export type Strain = 0 | 1 | 2

/** What the main process tells the renderer when it asks. */
export interface PowerInfo {
  mode: PowerMode
  hardware: Hardware
}

interface Share {
  slice: number
  rest: number
  /** Of the processor's threads. */
  threads: number
  /** Video memory left free for the desktop and programs opened later, MB. */
  headroom: number
  /** Most of the card's memory sxpaint takes, however free it is. */
  most: number
  texture: number
  triangles: number
}

/**
 * Every draw has a shortest time of its own, however small it is. With slices
 * of 5 ms that floor was most of the work, and a render took twice as long as
 * with 8 ms. Other programs wait 12 ms for it (99th percentile), 6 ms before.
 */
const SHARES: Record<PowerMode, Share> = {
  gentle: { slice: 8, rest: 0.4, threads: 0.25, headroom: 2048, most: 0.3, texture: 4096, triangles: 2_000_000 },
  balanced: { slice: 12, rest: 0.12, threads: 0.5, headroom: 1536, most: 0.42, texture: 8192, triangles: 4_000_000 },
  full: { slice: 24, rest: 0, threads: 1, headroom: 768, most: 0.6, texture: 8192, triangles: 8_000_000 }
}

/** The window itself, its canvases and the driver's own share, which nobody reports with holdVideo, MB. */
const UNCOUNTED_MB = 400
/** A card whose memory can't be read is taken to be a small one. */
const UNKNOWN_CARD_MB = 4096

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

/** The limits for a mode on this computer. `strain` takes them down while memory is short. */
export function deriveLimits(mode: PowerMode, hw: Hardware, strain: Strain = 0): Limits {
  const s = SHARES[mode]
  const card = hw.videoTotalMB ?? UNKNOWN_CARD_MB
  const others = hw.videoOthersMB ?? card * 0.35
  let videoMB = Math.min(card - others - s.headroom - UNCOUNTED_MB, card * s.most)
  if (strain) videoMB *= strain === 2 ? 0.35 : 0.6
  videoMB = Math.round(clamp(videoMB, 256, 16384))
  // Big textures and many triangles only make sense where the memory for them is.
  const texture = videoMB >= 2000 ? 8192 : videoMB >= 700 ? 4096 : 2048
  const triangles = clamp(Math.round((s.triangles * videoMB) / 2500), 250_000, s.triangles)
  const threads = Math.max(1, hw.threads)
  // Full still leaves a thread for the window and the desktop.
  const cpuThreads = clamp(Math.round(threads * s.threads), 1, Math.max(1, threads - 1))
  return {
    mode, gpuSliceMs: s.slice, gpuRest: s.rest, cpuThreads, videoMB,
    maxTexture: Math.min(s.texture, texture),
    maxTriangles: strain ? Math.round(triangles / 2) : triangles
  }
}

/** How short this computer is on memory now (null: unknown). */
export function strainOf(memoryMB: number, freeMemoryMB: number, videoFreeMB: number | null): Strain {
  // Windows starts swapping well before zero, and then the whole desktop stutters.
  const low = Math.min(2048, memoryMB * 0.08), out = low * 0.4
  if (freeMemoryMB < out || (videoFreeMB !== null && videoFreeMB < 150)) return 2
  if (freeMemoryMB < low || (videoFreeMB !== null && videoFreeMB < 500)) return 1
  return 0
}

export const isPowerMode = (v: unknown): v is PowerMode => POWER_MODES.includes(v as PowerMode)
