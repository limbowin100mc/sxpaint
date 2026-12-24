// The soundtrack: sound bytes kept by content hash (saved in the .sxp),
// decoding, beat detection, playback in step with the timeline, and a sound
// track for video exports. The same store keeps the sequence's videos,
// pictures and sounds (sequence-play.ts), saved under "sounds" in the .sxp.

import { editor } from '../engine/editor'
import { base64ToBytes, bytesToBase64 } from '../engine/io'
import { beatGrid, beatTime, detectBeats, mixDown, peaksOf } from './beats'
import { MAX_DURATION, type DocAudio } from './model'
import * as M from './motion'
import { initSequence } from './sequence-play'

interface Sound {
  bytes: Uint8Array
  mime: string
  buffer?: AudioBuffer
  decoding?: Promise<AudioBuffer>
}

const sounds = new Map<string, Sound>()

const MIMES: Record<string, string> = {
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', webm: 'audio/webm'
}

export const soundMime = (name: string): string | null => MIMES[name.split('.').pop()?.toLowerCase() ?? ''] ?? null

export function addSound(bytes: Uint8Array, mime: string, prefix = 'snd'): string {
  let h = 2166136261
  // A hash of the start, the end and the length is plenty to tell sounds apart.
  const step = Math.max(1, Math.floor(bytes.length / 65536))
  for (let i = 0; i < bytes.length; i += step) h = Math.imul(h ^ bytes[i], 16777619)
  const id = `${prefix}${(h >>> 0).toString(36)}${bytes.length.toString(36)}`
  if (!sounds.has(id)) sounds.set(id, { bytes, mime })
  return id
}

export const hasSound = (id: string): boolean => sounds.has(id)

/** The bytes kept under an asset id. */
export function assetBytes(id: string): { bytes: Uint8Array; mime: string } | null {
  const s = sounds.get(id)
  return s ? { bytes: s.bytes, mime: s.mime } : null
}

/** The sounds and media a project uses, for saving. */
export function saveSounds(): Record<string, { mime: string; data: string }> | undefined {
  const ids = new Set<string>(Object.keys(editor.motion.sequence?.media ?? {}))
  if (editor.motion.audio) ids.add(editor.motion.audio.asset)
  const out: Record<string, { mime: string; data: string }> = {}
  for (const id of ids) {
    const s = sounds.get(id)
    if (s) out[id] = { mime: s.mime, data: bytesToBase64(s.bytes) }
  }
  return Object.keys(out).length ? out : undefined
}

export function loadSounds(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return
  for (const [id, v] of Object.entries(raw as Record<string, { mime?: unknown; data?: unknown }>)) {
    if (typeof v?.data === 'string' && !sounds.has(id)) sounds.set(id, { bytes: base64ToBytes(v.data), mime: typeof v.mime === 'string' ? v.mime : 'audio/mpeg' })
  }
}

let ctx: AudioContext | null = null
export const audioContext = (): AudioContext => (ctx ??= new AudioContext())

export function decodeSound(id: string): Promise<AudioBuffer> {
  const s = sounds.get(id)
  if (!s) return Promise.reject(new Error(`The sound ${id} is not in this project.`))
  if (s.buffer) return Promise.resolve(s.buffer)
  // decodeAudioData takes its buffer away, so it gets a copy.
  s.decoding ??= audioContext()
    .decodeAudioData(s.bytes.slice().buffer)
    .then((b) => (s.buffer = b))
    .catch((e) => {
      s.decoding = undefined
      throw new Error(`That sound could not be read (${e instanceof Error ? e.message : String(e)}). MP3, WAV, OGG, M4A and FLAC work.`)
    })
  return s.decoding
}

export interface SoundAnalysis {
  length: number
  peaks: number[]
  bpm: number
  beats: number[]
  confidence: number
}

/** Peaks for the waveform and the beats, in the sound's own seconds. */
export async function analyse(id: string, opts: { bpm?: number; minBpm?: number; maxBpm?: number; strict?: boolean } = {}): Promise<SoundAnalysis> {
  const buf = await decodeSound(id)
  const chans = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i))
  const mono = mixDown(chans)
  // Beats only need the low end and the attacks: a lower rate is faster and finds the same beats.
  const factor = Math.max(1, Math.floor(buf.sampleRate / 22050))
  let small = mono
  if (factor > 1) {
    small = new Float32Array(Math.floor(mono.length / factor))
    for (let i = 0; i < small.length; i++) {
      let s = 0
      for (let k = 0; k < factor; k++) s += mono[i * factor + k]
      small[i] = s / factor
    }
  }
  const length = buf.duration
  const perSecond = Math.max(1, Math.min(50, Math.floor(8000 / Math.max(1, length))))
  const peaks = peaksOf(mono, buf.sampleRate, perSecond)
  const r = detectBeats(small, buf.sampleRate / factor, opts)
  return { length, peaks, ...r }
}

/** The time of beat b (from 0, fractional) on the timeline, or null without beats. */
export function beatAt(b: number, audio: DocAudio | undefined = editor.motion.audio): number | null {
  if (!audio?.beats?.length) return null
  return beatTime(audio.beats, b)
}

export { beatGrid }

// ---- playback -------------------------------------------------------------

let source: AudioBufferSourceNode | null = null
let gainNode: GainNode | null = null

function stop(): void {
  if (source) {
    try {
      source.stop()
    } catch {
      // already stopped
    }
    source.disconnect()
    source = null
  }
}

async function startAt(t: number): Promise<void> {
  stop()
  const a = editor.motion.audio
  if (!a || a.gain <= 0 || !sounds.has(a.asset)) return
  const buf = await decodeSound(a.asset).catch(() => null)
  if (!buf || !M.useMotion.getState().playing) return
  const c = audioContext()
  if (c.state === 'suspended') await c.resume().catch(() => undefined)
  stop()
  // The playhead may have moved while decoding.
  const now = M.useMotion.getState().time
  const pos = now - a.offset
  if (pos >= buf.duration) return
  gainNode ??= c.createGain()
  gainNode.gain.value = a.gain
  gainNode.connect(c.destination)
  const s = c.createBufferSource()
  s.buffer = buf
  s.connect(gainNode)
  // A sound that starts later on the timeline waits for its time.
  if (pos >= 0) s.start(0, pos)
  else s.start(c.currentTime - pos, 0)
  // The timeline's end (when it doesn't loop) stops it too.
  const left = M.span() - now
  if (left > 0) s.stop(c.currentTime + left)
  source = s
  void t
}

let started = false

/** Plays the soundtrack with the timeline (call once at start-up). */
export function initAudio(): void {
  if (started) return
  started = true
  initSequence()
  M.useMotion.subscribe((s, prev) => {
    if (s.playing && !prev.playing) void startAt(s.time)
    else if (!s.playing && prev.playing) stop()
    // A loop back to the start, or a jump, starts the sound again from there.
    else if (s.playing && (s.time < prev.time - 1e-3 || s.time - prev.time > 0.35)) void startAt(s.time)
  })
  let last: DocAudio | undefined
  editor.on('motion', () => {
    const a = editor.motion.audio
    if (a === last) return
    last = a
    if (gainNode && a) gainNode.gain.value = a.gain
    if (M.useMotion.getState().playing) void startAt(M.useMotion.getState().time)
  })
}

export const LIMITS = { maxLength: MAX_DURATION * 30 }

// ---- the soundtrack tool ------------------------------------------------------

export class SoundError extends Error {}
const bad = (msg: string): never => {
  throw new SoundError(msg)
}
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const r3 = (n: number): number => Math.round(n * 1000) / 1000

export interface SoundtrackRequest {
  path?: string
  remove?: boolean
  offset?: number
  gain?: number
  beats_per_bar?: number
  /** Find the beats again: a known bpm only finds where they fall. */
  detect?: { bpm?: number; min_bpm?: number; max_bpm?: number; even?: boolean }
  /** Beats by hand: a list of timeline seconds, or an even grid. */
  beats?: number[] | { bpm: number; first?: number }
  /** Make the timeline as long as the sound (or as `fit_bars` bars of it). */
  fit_timeline?: boolean
  fit_bars?: number
}

export function soundtrackInfo(): Record<string, unknown> {
  const a = editor.motion.audio
  if (!a) return { soundtrack: null }
  const per = a.beatsPerBar ?? 4
  const beats = a.beats ?? []
  return {
    soundtrack: {
      name: a.name,
      length: r3(a.length),
      offset: r3(a.offset),
      gain: a.gain,
      ...(a.bpm ? { bpm: a.bpm } : {}),
      beats_per_bar: per,
      beat_count: beats.length,
      bars: Math.floor(beats.length / per),
      first_beats: beats.slice(0, 16),
      ...(beats.length > 16 ? { last_beat: beats[beats.length - 1] } : {})
    },
    timeline_duration: editor.motion.duration
  }
}

export async function soundtrackCall(p: SoundtrackRequest): Promise<Record<string, unknown>> {
  if (p.remove) {
    if (editor.motion.audio) M.setDoc({ audio: undefined }, 'Remove soundtrack')
    return soundtrackInfo()
  }
  let a: DocAudio | undefined = editor.motion.audio ? { ...editor.motion.audio } : undefined
  let confidence: number | undefined
  if (p.path !== undefined) {
    const path = String(p.path)
    const mime = soundMime(path)
    if (!mime) bad('path should be a sound file: MP3, WAV, OGG, M4A, AAC or FLAC.')
    const api = window.sxpaint
    if (!api) bad('Reading sound files needs the sxpaint desktop app.')
    const file = await api!.readFile(path)
    if (!file) bad(`Couldn't read ${path}. Check that the file exists.`)
    if (file!.data.byteLength > 200 * 1024 * 1024) bad('That sound file is over 200 MB.')
    const id = addSound(file!.data, mime!)
    const an = await analyse(id, { bpm: p.detect?.bpm, minBpm: p.detect?.min_bpm, maxBpm: p.detect?.max_bpm, strict: p.detect?.even })
    if (an.length > LIMITS.maxLength) bad(`That sound is ${Math.round(an.length)} s long; at most ${LIMITS.maxLength} s.`)
    const offset = isNum(p.offset) ? p.offset : 0
    a = {
      asset: id,
      name: file!.name.slice(0, 120),
      offset,
      gain: a?.gain ?? 1,
      length: r3(an.length),
      peaks: an.peaks,
      ...(an.beats.length ? { beats: an.beats.map((b) => r3(b + offset)), bpm: an.bpm } : {}),
      ...(a?.beatsPerBar ? { beatsPerBar: a.beatsPerBar } : {})
    }
    confidence = an.confidence
  } else if (!a) bad('There is no soundtrack yet: give path (a sound file).')
  else {
    if (isNum(p.offset) && p.offset !== a.offset) {
      const d = p.offset - a.offset
      a.offset = p.offset
      if (a.beats) a.beats = a.beats.map((b) => r3(b + d))
    }
    if (p.detect) {
      const an = await analyse(a.asset, { bpm: p.detect.bpm, minBpm: p.detect.min_bpm, maxBpm: p.detect.max_bpm, strict: p.detect.even })
      a.beats = an.beats.map((b) => r3(b + a!.offset))
      a.bpm = an.bpm
      confidence = an.confidence
    }
  }
  if (isNum(p.offset) && p.offset < -MAX_DURATION * 4) bad('offset is too far back.')
  if (p.gain !== undefined) {
    if (!isNum(p.gain) || p.gain < 0 || p.gain > 2) bad('gain is 0 (silent) to 2.')
    a!.gain = p.gain
  }
  if (p.beats_per_bar !== undefined) {
    if (!Number.isInteger(p.beats_per_bar) || p.beats_per_bar < 1 || p.beats_per_bar > 16) bad('beats_per_bar is a whole number from 1 to 16.')
    a!.beatsPerBar = p.beats_per_bar
  }
  if (p.beats !== undefined) {
    if (Array.isArray(p.beats)) {
      if (!p.beats.every(isNum)) bad('beats must be timeline seconds.')
      a!.beats = [...p.beats].sort((x, y) => x - y).map(r3).slice(0, 20000)
      delete a!.bpm
    } else {
      const g = p.beats
      if (!isNum(g.bpm) || g.bpm < 20 || g.bpm > 400) bad('beats.bpm is 20 to 400.')
      const first = isNum(g.first) ? g.first : a!.offset
      a!.beats = beatGrid(g.bpm, first, Math.max(first, a!.offset + a!.length, editor.motion.duration))
      a!.bpm = g.bpm
    }
  }
  const patch: Partial<typeof editor.motion> = { audio: a }
  if (p.fit_bars !== undefined) {
    if (!isNum(p.fit_bars) || p.fit_bars <= 0) bad('fit_bars must be above 0.')
    const t = beatAt(p.fit_bars * (a!.beatsPerBar ?? 4), a)
    if (t === null) bad('fit_bars needs beats.')
    patch.duration = Math.min(MAX_DURATION, Math.max(0.1, t!))
  } else if (p.fit_timeline) patch.duration = Math.min(MAX_DURATION, Math.max(0.1, a!.offset + a!.length))
  M.setDoc(patch, p.path ? 'Add soundtrack' : 'Soundtrack')
  return { ...soundtrackInfo(), ...(confidence !== undefined ? { beat_confidence: confidence } : {}) }
}
