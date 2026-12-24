// Turns pictures and sound into WebM or MP4, as fast or as slowly as the
// computer manages: every frame carries its own time, so a busy computer
// makes the export take longer and never changes what is in it.

import { writeMp4, writeWebm, type AudioTrack, type Chunk, type Colour, type VideoTrack } from './container'

const VIDEO: Record<'mp4' | 'webm', { codec: string; kind: VideoTrack['codec'] }[]> = {
  // High profile, in the levels that allow ever larger pictures.
  mp4: ['avc1.640033', 'avc1.640034', 'avc1.64003c', 'avc1.4d0033', 'avc1.42e034'].map((codec) => ({ codec, kind: 'avc' })),
  webm: [{ codec: 'vp09.00.51.08', kind: 'vp9' }, { codec: 'vp09.00.61.08', kind: 'vp9' }, { codec: 'vp8', kind: 'vp8' }]
}
/** Seconds between frames a player can start from. */
const KEY_EVERY = 2
const RATE = 48000

const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 }
const TRANSFER: Record<string, number> = { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13 }
const MATRICES: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 }

function colourOf(c: VideoColorSpaceInit | undefined): Colour | undefined {
  const primaries = PRIMARIES[c?.primaries ?? ''], transfer = TRANSFER[c?.transfer ?? ''], matrix = MATRICES[c?.matrix ?? '']
  return primaries === undefined || transfer === undefined || matrix === undefined ? undefined : { primaries, transfer, matrix, full: !!c?.fullRange }
}

const bytesOf = (b: AllowSharedBufferSource | undefined): Uint8Array | undefined =>
  !b ? undefined : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength).slice() : new Uint8Array(b as ArrayBuffer).slice()

function copied(c: EncodedVideoChunk | EncodedAudioChunk): Uint8Array {
  const out = new Uint8Array(c.byteLength)
  c.copyTo(out)
  return out
}

export const canEncode = (): boolean => typeof VideoEncoder !== 'undefined' && typeof AudioEncoder !== 'undefined'

export interface Pictures {
  format: 'mp4' | 'webm'
  canvas: HTMLCanvasElement
  fps: number
  count: number
  /** Puts frame i on the canvas. */
  draw(i: number): Promise<void> | void
  onFrame?(done: number): void
}

/** Encodes every frame with one encoder; throws if it gives up or leaves a frame out. */
async function encodeWith(p: Pictures, config: VideoEncoderConfig, kind: VideoTrack['codec']): Promise<VideoTrack> {
  const { width, height } = p.canvas
  const chunks: Chunk[] = []
  let failed: Error | null = null, about: VideoDecoderConfig | undefined
  const enc = new VideoEncoder({
    output: (c, meta) => {
      about ??= meta?.decoderConfig
      const i = Math.round((c.timestamp * p.fps) / 1e6)
      chunks.push({ data: copied(c), key: c.type === 'key', at: i / p.fps, length: 1 / p.fps })
    },
    error: (e) => (failed = e)
  })
  try {
    enc.configure(config)
    const every = Math.max(1, Math.round(p.fps * KEY_EVERY))
    for (let i = 0; i < p.count; i++) {
      await p.draw(i)
      if (failed) throw failed
      const frame = new VideoFrame(p.canvas, { timestamp: Math.round((i * 1e6) / p.fps), duration: Math.round(1e6 / p.fps), alpha: 'discard' })
      enc.encode(frame, { keyFrame: i % every === 0 })
      frame.close()
      p.onFrame?.((i + 1) / p.count)
      // No further ahead than a few frames: they wait in the graphics card's memory.
      while (enc.encodeQueueSize > 3 && !failed) await new Promise<void>((r) => enc.addEventListener('dequeue', () => r(), { once: true }))
    }
    await enc.flush()
    if (failed) throw failed
  } finally {
    if (enc.state !== 'closed') enc.close()
  }
  if (chunks.length !== p.count) throw new Error(`the encoder returned ${chunks.length} of ${p.count} frames`)
  return { codec: kind, width, height, fps: p.fps, chunks, description: bytesOf(about?.description), colour: colourOf(about?.colorSpace) }
}

export async function encodePictures(p: Pictures): Promise<VideoTrack> {
  const { width, height } = p.canvas
  let last: Error | null = null
  // The computer's own encoder first; the built-in one when it can't, or gives up on the way.
  for (const hardwareAcceleration of ['no-preference', 'prefer-software'] as const) {
    for (const { codec, kind } of VIDEO[p.format]) {
      const config: VideoEncoderConfig = {
        codec, width, height, framerate: p.fps, hardwareAcceleration, latencyMode: 'quality', alpha: 'discard',
        bitrate: Math.round(Math.min(40e6, Math.max(4e6, width * height * p.fps * 0.2))),
        ...(kind === 'avc' ? { avc: { format: 'avc' as const } } : {})
      }
      if (!(await VideoEncoder.isConfigSupported(config).catch(() => null))?.supported) continue
      try {
        return await encodeWith(p, config, kind)
      } catch (err) {
        if ((err as Error).name === 'AbortError' || !(err instanceof DOMException || /^the encoder/.test((err as Error).message))) throw err
        last = err as Error
        console.warn(`[export] ${codec} (${hardwareAcceleration}) gave up: ${last.message}`)
      }
      break
    }
  }
  throw new Error(last ? `The video could not be encoded: ${last.message}` : `This system can't make ${p.format.toUpperCase()} video at ${width} × ${height}. Try a smaller size${p.format === 'mp4' ? ' or WebM' : ''}.`)
}

/** Encodes a mix (48 kHz) played `passes` times, each `every` seconds after the one before. */
export async function encodeSound(mix: AudioBuffer, format: 'mp4' | 'webm', passes: number, every: number): Promise<AudioTrack> {
  const channels = 2, base = { sampleRate: RATE, numberOfChannels: channels, bitrate: 192000 }
  const kinds = format === 'mp4' ? (['mp4a.40.2', 'opus'] as const) : (['opus'] as const)
  let codec: string | undefined
  for (const k of kinds) if (!codec && (await AudioEncoder.isConfigSupported({ ...base, codec: k }).catch(() => null))?.supported) codec = k
  if (!codec) throw new Error('This system can\'t encode the sound. Remove the soundtrack to export without it.')
  const aac = codec !== 'opus'
  const chunks: Chunk[] = []
  let failed: Error | null = null, about: Uint8Array | undefined, at = 0
  const enc = new AudioEncoder({
    output: (c, meta) => {
      about ??= bytesOf(meta?.decoderConfig?.description)
      const length = aac ? 1024 / RATE : (c.duration ?? 20000) / 1e6
      chunks.push({ data: copied(c), key: true, at, length })
      at += length
    },
    error: (e) => (failed = e)
  })
  enc.configure({ ...base, codec })
  const one = Math.round(every * RATE), samples = one * passes, step = 4800
  const from = Array.from({ length: channels }, (_, c) => mix.getChannelData(Math.min(c, mix.numberOfChannels - 1)))
  // A little silence after the end pushes the last sounds out of the encoder.
  for (let s = 0; s < samples + 4096 && !failed; s += step) {
    const n = Math.min(step, samples + 4096 - s), data = new Float32Array(n * channels)
    for (let c = 0; c < channels; c++) {
      for (let i = 0; i < n; i++) if (s + i < samples) data[c * n + i] = from[c][(s + i) % one] ?? 0
    }
    const a = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: n, numberOfChannels: channels, timestamp: Math.round((s * 1e6) / RATE), data })
    enc.encode(a)
    a.close()
    while (enc.encodeQueueSize > 20 && !failed) await new Promise<void>((r) => enc.addEventListener('dequeue', () => r(), { once: true }))
  }
  if (!failed) await enc.flush()
  if (enc.state !== 'closed') enc.close()
  if (failed) throw new Error(`The sound could not be encoded: ${(failed as Error).message}`)
  if (!about || !chunks.length) throw new Error('The sound could not be encoded.')
  // Windows' AAC encoder adds nothing in front (measured with a click); Opus says how much it adds.
  const skip = aac ? 0 : new DataView(about.buffer).getUint16(10, true)
  const last = (samples + skip) / RATE
  return { codec: aac ? 'aac' : 'opus', rate: RATE, channels, chunks: chunks.filter((k) => k.at < last - 1e-9), description: about, skip, samples }
}

export const writeVideo = (format: 'mp4' | 'webm', video: VideoTrack, sound: AudioTrack | null): Uint8Array<ArrayBuffer> => (format === 'mp4' ? writeMp4(video, sound) : writeWebm(video, sound))
