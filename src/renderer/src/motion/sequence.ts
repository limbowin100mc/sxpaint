// The sequence: clip-timeline video editing on top of the document timeline.
// Video tracks hold imported videos, pictures and clips of the document's own
// animation; audio tracks hold sounds. Clips on one track never overlap, and
// a transition joins a clip to the one right after it on its track.
//
// Pure data and math only (no editor, DOM or WebAudio), so every edit, the
// picture plan for a moment and the audio mix plan run in unit tests. The
// runtime (sequence-play.ts) draws the plan and plays the mix; the bytes of
// each medium live in the asset store by content hash (audio.ts).
//
// Times are timeline seconds unless they say "source": a clip shows its
// medium from `in` (source seconds) for `length` timeline seconds, at `speed`.

export const SEQ_MAX = 600
/** The shortest clip, seconds. */
export const MIN_CLIP = 0.05
const EPS = 1e-3
const MAX_TRACKS = 8

export type TrackKind = 'video' | 'audio'
export type ClipKind = 'video' | 'image' | 'doc' | 'audio'
export const TRANSITIONS = ['crossfade', 'dip-black', 'dip-white', 'wipe'] as const
export type TransitionKind = (typeof TRANSITIONS)[number]
export const WIPE_DIRECTIONS = ['left', 'right', 'up', 'down'] as const
export type WipeDirection = (typeof WIPE_DIRECTIONS)[number]
/** How a clip that lands on others is placed: refuse, push the others later, or cut them away. */
export type PlaceMode = 'error' | 'insert' | 'overwrite'

/** An imported file. Its bytes are in the asset store under `id`. */
export interface SeqMedia {
  id: string
  kind: 'video' | 'image' | 'audio'
  name: string
  mime: string
  /** Seconds; 0 for a picture. */
  length: number
  width: number
  height: number
  /** A video with a sound track (or any sound file). */
  hasAudio: boolean
  /** Loudness envelope for the waveform, 0 to 1, `peakRate` a second. */
  peaks?: number[]
  peakRate?: number
}

export interface SeqTrack {
  id: string
  kind: TrackKind
  name: string
  /** No sound from this track. */
  muted?: boolean
  /** No picture from this track (video tracks). */
  hidden?: boolean
  /** Loudness of the whole track, 0 to 2. Default 1. */
  volume?: number
}

export interface SeqClip {
  id: string
  track: string
  kind: ClipKind
  /** The medium (not for document clips). */
  media?: string
  name: string
  /** Timeline seconds where it starts. */
  start: number
  /** Timeline seconds it lasts. */
  length: number
  /** Source seconds where it starts (document clips: the document's own time). */
  in: number
  speed: number
  /** Loudness, 0 to 2. */
  volume: number
  /** Seconds the sound fades in and out. */
  fadeIn: number
  fadeOut: number
  /** No sound from this clip. */
  muted?: boolean
}

/** Joins `clip` to the clip right after it on its track. */
export interface SeqTransition {
  id: string
  clip: string
  kind: TransitionKind
  /** Seconds, centred on the cut. */
  duration: number
  direction?: WipeDirection
}

export interface Sequence {
  /** In display order: video tracks top to bottom (the first is drawn on top), then audio tracks. */
  tracks: SeqTrack[]
  clips: SeqClip[]
  transitions: SeqTransition[]
  media: Record<string, SeqMedia>
}

export class SeqError extends Error {}
const bad = (msg: string): never => {
  throw new SeqError(msg)
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))
export const r3 = (n: number): number => Math.round(n * 1000) / 1000
let seq = 0
export const seqId = (prefix: string): string => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`
const fmt = (t: number): string => `${r3(t)} s`

// ── Basics ────────────────────────────────────────────────────────────────

export function emptySequence(): Sequence {
  return {
    tracks: [
      { id: 'V1', kind: 'video', name: 'Video 1' },
      { id: 'A1', kind: 'audio', name: 'Audio 1' }
    ],
    clips: [],
    transitions: [],
    media: {}
  }
}

export function cloneSequence(s: Sequence): Sequence {
  return {
    tracks: s.tracks.map((t) => ({ ...t })),
    clips: s.clips.map((c) => ({ ...c })),
    transitions: s.transitions.map((t) => ({ ...t })),
    media: Object.fromEntries(Object.entries(s.media).map(([k, m]) => [k, { ...m, ...(m.peaks ? { peaks: [...m.peaks] } : {}) }]))
  }
}

export const clipEnd = (c: SeqClip): number => c.start + c.length
/** The source time shown at timeline time t (not clamped). */
export const sourceAt = (c: SeqClip, t: number): number => c.in + (t - c.start) * c.speed
export const trackKindOf = (k: ClipKind): TrackKind => (k === 'audio' ? 'audio' : 'video')

/** Where the medium ends, in source seconds (pictures and the document go on for ever). */
export function sourceLimit(s: Sequence, c: SeqClip): number {
  if (c.kind === 'image' || c.kind === 'doc') return Infinity
  const m = c.media ? s.media[c.media] : undefined
  return m && m.length > 0 ? m.length : Infinity
}

export function trackClips(s: Sequence, track: string): SeqClip[] {
  return s.clips.filter((c) => c.track === track).sort((a, b) => a.start - b.start)
}

export function sequenceEnd(s: Sequence | undefined): number {
  if (!s) return 0
  return s.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0)
}

/** Whether the sequence makes pictures (a clip on a video track). */
export const hasPicture = (s: Sequence | undefined): boolean => !!s?.clips.some((c) => c.kind !== 'audio')

export function getClip(s: Sequence, id: string | undefined, where = 'clip'): SeqClip {
  if (!id) bad(`${where} is required: a clip id (get_sequence lists them).`)
  const c = s.clips.find((x) => x.id === id)
  if (!c) bad(`${where}: there is no clip "${id}". ${s.clips.length ? `Clips: ${s.clips.slice(0, 12).map((x) => x.id).join(', ')}.` : 'The sequence has no clips yet: add one with add_clip.'}`)
  return c!
}

export function getTrack(s: Sequence, id: string | undefined, where = 'track'): SeqTrack {
  const t = s.tracks.find((x) => x.id === id)
  if (!t) bad(`${where}: there is no track "${id}". Tracks: ${s.tracks.map((x) => x.id).join(', ')}.`)
  return t!
}

/** The clip that starts where this one ends, on the same track. */
export function nextClip(s: Sequence, c: SeqClip): SeqClip | undefined {
  return trackClips(s, c.track).find((x) => x.id !== c.id && Math.abs(x.start - clipEnd(c)) < EPS)
}

export function prevClip(s: Sequence, c: SeqClip): SeqClip | undefined {
  return trackClips(s, c.track).find((x) => x.id !== c.id && Math.abs(clipEnd(x) - c.start) < EPS)
}

/** Keeps the sequence tidy after an edit: order, transitions that still join two clips, media still in use. */
export function normalize(s: Sequence): Sequence {
  const order = new Map(s.tracks.map((t, i) => [t.id, i]))
  s.clips = s.clips.filter((c) => order.has(c.track)).sort((a, b) => order.get(a.track)! - order.get(b.track)! || a.start - b.start)
  for (const c of s.clips) {
    c.start = r3(c.start)
    c.length = r3(c.length)
    c.in = r3(c.in)
    c.fadeIn = Math.min(c.fadeIn, c.length)
    c.fadeOut = Math.min(c.fadeOut, c.length)
  }
  const seen = new Set<string>()
  s.transitions = s.transitions.filter((tr) => {
    const a = s.clips.find((c) => c.id === tr.clip)
    if (!a || a.kind === 'audio' || seen.has(tr.clip)) return false
    const b = nextClip(s, a)
    if (!b) return false
    seen.add(tr.clip)
    tr.duration = r3(Math.max(MIN_CLIP, Math.min(tr.duration, a.length, b.length)))
    return true
  })
  const used = new Set(s.clips.map((c) => c.media).filter(Boolean) as string[])
  for (const id of Object.keys(s.media)) if (!used.has(id)) delete s.media[id]
  return s
}

// ── Placing clips ─────────────────────────────────────────────────────────

function overlapping(s: Sequence, c: SeqClip): SeqClip[] {
  return s.clips.filter((x) => x.id !== c.id && x.track === c.track && x.start < clipEnd(c) - EPS && clipEnd(x) > c.start + EPS)
}

/** Cuts `x` to the part before `t` and returns the part after it (a new clip). */
function cut(s: Sequence, x: SeqClip, t: number): SeqClip {
  const right: SeqClip = { ...x, id: seqId('clip'), start: t, length: clipEnd(x) - t, in: sourceAt(x, t), fadeIn: 0 }
  x.length = t - x.start
  x.fadeOut = 0
  // The way out of the clip belongs to its second part now.
  for (const tr of s.transitions) if (tr.clip === x.id) tr.clip = right.id
  s.clips.push(right)
  return right
}

/** Puts `c` (already in s.clips) where it says, dealing with clips it lands on. */
function place(s: Sequence, c: SeqClip, mode: PlaceMode): void {
  const hits = overlapping(s, c)
  if (!hits.length) return
  if (mode === 'error') {
    const h = hits[0]
    const free = trackClips(s, c.track).filter((x) => x.id !== c.id)
    const after = free.length ? clipEnd(free[free.length - 1]) : 0
    bad(
      `That puts ${c.name} (${fmt(c.start)} to ${fmt(clipEnd(c))}) on top of ${h.name} (${h.id}, ${fmt(h.start)} to ${fmt(clipEnd(h))}) on track ${c.track}. ` +
        `Start it at ${fmt(after)} or later, pick another track, or say mode "insert" (pushes later clips along) or "overwrite" (cuts away what is under it).`
    )
  }
  if (mode === 'insert') {
    const at = c.start
    for (const x of [...s.clips]) if (x.id !== c.id && x.track === c.track && x.start < at - EPS && clipEnd(x) > at + EPS) cut(s, x, at)
    for (const x of s.clips) if (x.id !== c.id && x.track === c.track && x.start >= at - EPS) x.start += c.length
    return
  }
  const a = c.start, b = clipEnd(c)
  for (const x of hits) {
    if (x.start >= a - EPS && clipEnd(x) <= b + EPS) s.clips = s.clips.filter((y) => y.id !== x.id)
    else if (x.start < a && clipEnd(x) > b) {
      const right = cut(s, x, a)
      const off = b - right.start
      right.in = sourceAt(right, b)
      right.start = b
      right.length -= off
    } else if (x.start < a) {
      x.length = a - x.start
      x.fadeOut = Math.min(x.fadeOut, x.length)
    } else {
      const off = b - x.start
      x.in = sourceAt(x, b)
      x.start = b
      x.length -= off
      x.fadeIn = Math.min(x.fadeIn, x.length)
    }
  }
}

function checkTime(v: unknown, what: string, lo = 0, hi = SEQ_MAX): number {
  if (!isNum(v)) bad(`${what} must be a number of seconds.`)
  if ((v as number) < lo - EPS || (v as number) > hi + EPS) bad(`${what} is ${v}; it must be from ${lo} to ${hi}.`)
  return v as number
}

function checkEnd(c: SeqClip): void {
  if (clipEnd(c) > SEQ_MAX + EPS) bad(`That ends at ${fmt(clipEnd(c))}; a sequence is at most ${SEQ_MAX} s long.`)
}

export interface TrackSpec {
  kind: TrackKind
  name?: string
}

export function addTrack(s0: Sequence, spec: TrackSpec): { seq: Sequence; track: SeqTrack } {
  const s = cloneSequence(s0)
  const kind = spec.kind === 'audio' ? 'audio' : spec.kind === 'video' ? 'video' : bad('kind is "video" or "audio".')
  const same = s.tracks.filter((t) => t.kind === kind)
  if (same.length >= MAX_TRACKS) bad(`There are already ${MAX_TRACKS} ${kind} tracks.`)
  let n = same.length + 1
  const prefix = kind === 'video' ? 'V' : 'A'
  while (s.tracks.some((t) => t.id === `${prefix}${n}`)) n++
  const track: SeqTrack = { id: `${prefix}${n}`, kind, name: spec.name?.slice(0, 40) || `${kind === 'video' ? 'Video' : 'Audio'} ${n}` }
  // A new video track goes on top of the others; a new audio track below them.
  if (kind === 'video') s.tracks.unshift(track)
  else s.tracks.push(track)
  return { seq: s, track }
}

export function removeTrack(s0: Sequence, id: string): Sequence {
  const s = cloneSequence(s0)
  const t = getTrack(s, id)
  if (s.tracks.filter((x) => x.kind === t.kind).length <= 1) bad(`${id} is the last ${t.kind} track; a sequence keeps one of each.`)
  s.tracks = s.tracks.filter((x) => x.id !== id)
  return normalize(s)
}

export interface ClipSpec {
  kind: ClipKind
  media?: SeqMedia
  track?: string
  start?: number
  in?: number
  length?: number
  speed?: number
  volume?: number
  fadeIn?: number
  fadeOut?: number
  name?: string
  mode?: PlaceMode
  /** The document animation's length, for document clips. */
  docLength?: number
}

function checkSpeed(v: unknown): number {
  if (v === undefined) return 1
  if (!isNum(v) || v < 0.1 || v > 10) bad('speed is 0.1 (slow motion) to 10.')
  return v as number
}

function checkVolume(v: unknown, what = 'volume'): number {
  if (!isNum(v) || v < 0 || v > 2) bad(`${what} is 0 (silent) to 2.`)
  return v as number
}

export function addClip(s0: Sequence, spec: ClipSpec): { seq: Sequence; clip: SeqClip } {
  const s = cloneSequence(s0)
  const kind = spec.kind
  if (!['video', 'image', 'doc', 'audio'].includes(kind)) bad('A clip is a video, an image, a sound or the document ("doc").')
  const media = spec.media
  if (kind !== 'doc') {
    if (!media) bad(`A ${kind} clip needs a file.`)
    // A video's sound can go on an audio track by itself.
    const fits = kind === 'audio' ? media!.kind === 'audio' || (media!.kind === 'video' && media!.hasAudio) : media!.kind === kind
    if (!fits) bad(`${media!.name} is ${media!.kind === 'audio' ? 'a sound' : `a ${media!.kind}`}${media!.kind === 'video' && !media!.hasAudio ? ' without sound' : ''}, so it can't be a ${kind === 'audio' ? 'sound' : kind} clip.`)
    s.media[media!.id] = { ...media! }
  }
  const tk = trackKindOf(kind)
  let track: SeqTrack
  if (spec.track !== undefined) {
    track = getTrack(s, spec.track)
    if (track.kind !== tk) bad(`Track ${track.id} is a ${track.kind} track; ${kind === 'audio' ? 'sounds go on audio tracks' : 'pictures go on video tracks'} (${s.tracks.filter((t) => t.kind === tk).map((t) => t.id).join(', ')}).`)
  } else track = s.tracks.filter((t) => t.kind === tk).slice(-1)[0] ?? bad(`There is no ${tk} track.`)
  const speed = checkSpeed(spec.speed)
  const inPt = spec.in === undefined ? 0 : checkTime(spec.in, 'in', 0, 3600)
  const limit = kind === 'video' || kind === 'audio' ? media!.length : Infinity
  if (inPt >= limit - MIN_CLIP) bad(`in is ${inPt} s, but ${media!.name} is only ${r3(limit)} s long.`)
  const room = (limit - inPt) / speed
  const fallback = kind === 'image' ? 3 : kind === 'doc' ? Math.max(MIN_CLIP, ((spec.docLength ?? 5) - inPt) / speed) : room
  const length = spec.length === undefined ? fallback : checkTime(spec.length, 'length', MIN_CLIP)
  if (length > room + EPS) bad(`length ${length} s runs past the end of ${media!.name}: from in ${inPt} s at speed ${speed} it has ${r3(room)} s.`)
  const after = trackClips(s, track.id)
  const start = spec.start === undefined ? (after.length ? clipEnd(after[after.length - 1]) : 0) : checkTime(spec.start, 'start')
  const clip: SeqClip = {
    id: seqId('clip'),
    track: track.id,
    kind,
    ...(media ? { media: media.id } : {}),
    name: (spec.name || (kind === 'doc' ? 'Document' : media!.name)).slice(0, 80),
    start,
    length: Math.min(length, room),
    in: inPt,
    speed,
    volume: spec.volume === undefined ? 1 : checkVolume(spec.volume),
    fadeIn: spec.fadeIn === undefined ? 0 : checkTime(spec.fadeIn, 'fade_in', 0, length),
    fadeOut: spec.fadeOut === undefined ? 0 : checkTime(spec.fadeOut, 'fade_out', 0, length)
  }
  checkEnd(clip)
  s.clips.push(clip)
  place(s, clip, spec.mode ?? 'error')
  return { seq: normalize(s), clip: s.clips.find((c) => c.id === clip.id)! }
}

export interface MoveSpec {
  start?: number
  track?: string
  mode?: PlaceMode
}

export function moveClip(s0: Sequence, id: string, spec: MoveSpec): Sequence {
  const s = cloneSequence(s0)
  const c = getClip(s, id)
  if (spec.track !== undefined) {
    const t = getTrack(s, spec.track)
    if (t.kind !== trackKindOf(c.kind)) bad(`${c.name} can't go on ${t.id}: it is a ${t.kind} track.`)
    c.track = t.id
  }
  if (spec.start !== undefined) c.start = checkTime(spec.start, 'start')
  checkEnd(c)
  place(s, c, spec.mode ?? 'error')
  return normalize(s)
}

/** How far each edge of a clip can be dragged: its neighbours and its source. */
export function trimBounds(s: Sequence, id: string): { minStart: number; maxStart: number; minEnd: number; maxEnd: number } {
  const c = getClip(s, id)
  const others = trackClips(s, c.track).filter((x) => x.id !== c.id)
  const before = others.filter((x) => clipEnd(x) <= c.start + EPS).pop()
  const after = others.find((x) => x.start >= clipEnd(c) - EPS)
  const limit = sourceLimit(s, c)
  const minStart = Math.max(before ? clipEnd(before) : 0, c.start - c.in / c.speed)
  const maxEnd = Math.min(after ? after.start : SEQ_MAX, c.start + (limit - c.in) / c.speed)
  return { minStart: r3(minStart), maxStart: r3(clipEnd(c) - MIN_CLIP), minEnd: r3(c.start + MIN_CLIP), maxEnd: r3(maxEnd) }
}

export interface TrimSpec {
  /** New timeline time of the clip's left edge (moves its in point with it). */
  start?: number
  /** New timeline time of its right edge. */
  end?: number
}

export function trimClip(s0: Sequence, id: string, spec: TrimSpec): Sequence {
  const s = cloneSequence(s0)
  const c = getClip(s, id)
  const b = trimBounds(s, id)
  if (spec.start === undefined && spec.end === undefined) bad('trim needs start (the new left edge) or end (the new right edge), in timeline seconds.')
  const end = spec.end === undefined ? clipEnd(c) : checkTime(spec.end, 'end')
  if (spec.end !== undefined && end > b.maxEnd + EPS) {
    const why = sourceLimit(s, c) < Infinity && Math.abs(b.maxEnd - (c.start + (sourceLimit(s, c) - c.in) / c.speed)) < EPS ? 'the end of its source' : 'the next clip'
    bad(`end ${r3(end)} s goes past ${why} at ${fmt(b.maxEnd)}. Trim to ${fmt(b.maxEnd)} or less${why === 'the next clip' ? ', or move the next clip first' : ''}.`)
  }
  if (spec.start !== undefined) {
    const start = checkTime(spec.start, 'start')
    if (start < b.minStart - EPS) {
      const why = Math.abs(b.minStart - (c.start - c.in / c.speed)) < EPS ? 'the start of its source' : 'the clip before it'
      bad(`start ${r3(start)} s goes before ${why} at ${fmt(b.minStart)}. Trim to ${fmt(b.minStart)} or later.`)
    }
    c.in = sourceAt(c, start)
    c.start = start
  }
  c.length = end - c.start
  if (c.length < MIN_CLIP - EPS) bad(`That leaves ${c.name} ${r3(Math.max(0, c.length))} s long; a clip is at least ${MIN_CLIP} s.`)
  return normalize(s)
}

/** Splits clips at `time`: the ones listed, or every clip under it. */
export function splitClips(s0: Sequence, time: number, ids?: string[]): { seq: Sequence; made: { left: string; right: string }[] } {
  const s = cloneSequence(s0)
  checkTime(time, 'time')
  const pick = ids?.length ? ids.map((id) => getClip(s, id)) : s.clips.filter((c) => c.start < time && clipEnd(c) > time)
  const made: { left: string; right: string }[] = []
  for (const c of pick) {
    if (time <= c.start + MIN_CLIP - EPS || time >= clipEnd(c) - MIN_CLIP + EPS) {
      if (ids?.length) bad(`${fmt(time)} is not inside ${c.name} (${c.id}, ${fmt(c.start)} to ${fmt(clipEnd(c))}).`)
      continue
    }
    const right = cut(s, c, time)
    made.push({ left: c.id, right: right.id })
  }
  if (!made.length) bad(`No clip is under ${fmt(time)} to split. Move the playhead onto a clip.`)
  return { seq: normalize(s), made }
}

/** Removes a clip; ripple also closes the gap by pulling the later clips on its track back. */
export function removeClip(s0: Sequence, id: string, ripple = false): Sequence {
  const s = cloneSequence(s0)
  const c = getClip(s, id)
  s.clips = s.clips.filter((x) => x.id !== id)
  if (ripple) for (const x of s.clips) if (x.track === c.track && x.start >= clipEnd(c) - EPS) x.start -= c.length
  return normalize(s)
}

export interface TransitionSpec {
  clip: string
  kind: TransitionKind | 'none'
  duration?: number
  direction?: WipeDirection
}

export function setTransition(s0: Sequence, spec: TransitionSpec): Sequence {
  const s = cloneSequence(s0)
  const a = getClip(s, spec.clip)
  s.transitions = s.transitions.filter((t) => t.clip !== a.id)
  if (spec.kind === 'none') return normalize(s)
  if (!(TRANSITIONS as readonly string[]).includes(spec.kind)) bad(`kind is one of ${TRANSITIONS.join(', ')}, or none to remove it.`)
  if (a.kind === 'audio') bad(`${a.name} is a sound: transitions join pictures. For sounds use set_audio fade_in and fade_out.`)
  const b = nextClip(s, a)
  if (!b) {
    const later = trackClips(s, a.track).find((x) => x.start > clipEnd(a) - EPS)
    bad(
      later
        ? `${a.name} ends at ${fmt(clipEnd(a))} but the next clip on ${a.track} (${later.id}) starts at ${fmt(later.start)}. A transition joins two clips that touch: move ${later.id} to ${fmt(clipEnd(a))} first.`
        : `Nothing follows ${a.name} on ${a.track}; a transition joins it to the clip right after it.`
    )
  }
  const duration = spec.duration === undefined ? Math.min(0.5, a.length, b!.length) : checkTime(spec.duration, 'duration', MIN_CLIP, 10)
  const most = Math.min(a.length, b!.length)
  if (duration > most + EPS) bad(`duration ${duration} s is longer than the shorter of the two clips (${r3(most)} s).`)
  if (spec.direction !== undefined && !(WIPE_DIRECTIONS as readonly string[]).includes(spec.direction)) bad(`direction is one of ${WIPE_DIRECTIONS.join(', ')}.`)
  s.transitions.push({
    id: seqId('tr'),
    clip: a.id,
    kind: spec.kind,
    duration,
    ...(spec.kind === 'wipe' ? { direction: spec.direction ?? 'left' } : {})
  })
  return normalize(s)
}

export interface ClipProps {
  volume?: number
  fadeIn?: number
  fadeOut?: number
  muted?: boolean
  speed?: number
  name?: string
}

export function setClipProps(s0: Sequence, id: string, p: ClipProps): Sequence {
  const s = cloneSequence(s0)
  const c = getClip(s, id)
  if (p.speed !== undefined) {
    const speed = checkSpeed(p.speed)
    const span = c.length * c.speed
    const length = span / speed
    const next = trackClips(s, c.track).find((x) => x.id !== c.id && x.start >= clipEnd(c) - EPS)
    if (next && c.start + length > next.start + EPS) bad(`At speed ${speed}, ${c.name} would last ${r3(length)} s and run into ${next.id} at ${fmt(next.start)}. Move or ripple-delete what follows first, or trim it.`)
    c.speed = speed
    c.length = length
    checkEnd(c)
  }
  if (p.volume !== undefined) c.volume = checkVolume(p.volume)
  if (p.fadeIn !== undefined) c.fadeIn = checkTime(p.fadeIn, 'fade_in', 0, c.length)
  if (p.fadeOut !== undefined) c.fadeOut = checkTime(p.fadeOut, 'fade_out', 0, c.length)
  if (p.muted !== undefined) c.muted = p.muted || undefined
  if (p.name !== undefined) c.name = String(p.name).slice(0, 80) || c.name
  return normalize(s)
}

export interface TrackProps {
  volume?: number
  muted?: boolean
  hidden?: boolean
  name?: string
}

export function setTrackProps(s0: Sequence, id: string, p: TrackProps): Sequence {
  const s = cloneSequence(s0)
  const t = getTrack(s, id)
  if (p.volume !== undefined) t.volume = checkVolume(p.volume)
  if (p.muted !== undefined) t.muted = p.muted || undefined
  if (p.hidden !== undefined) {
    if (t.kind !== 'video') bad(`${t.id} is an audio track: hidden is for video tracks (use muted).`)
    t.hidden = p.hidden || undefined
  }
  if (p.name !== undefined) t.name = String(p.name).slice(0, 40) || t.name
  return s
}

// ── Snapping ──────────────────────────────────────────────────────────────

/** Times a dragged clip edge snaps to: 0, other clips' edges, the playhead and beats. */
export function snapPoints(s: Sequence, opts: { exclude?: string[]; beats?: number[]; playhead?: number } = {}): number[] {
  const out = new Set<number>([0])
  for (const c of s.clips) {
    if (opts.exclude?.includes(c.id)) continue
    out.add(r3(c.start))
    out.add(r3(clipEnd(c)))
  }
  if (opts.playhead !== undefined) out.add(r3(opts.playhead))
  for (const b of opts.beats ?? []) if (b >= 0) out.add(r3(b))
  return [...out].sort((a, b) => a - b)
}

/** The nearest point within `tol` seconds, or t itself. */
export function snapTo(t: number, points: number[], tol: number): { t: number; snapped: boolean } {
  let best = t, bd = Infinity
  for (const p of points) {
    const d = Math.abs(p - t)
    if (d < bd) {
      bd = d
      best = p
    }
  }
  return bd <= tol ? { t: best, snapped: true } : { t, snapped: false }
}

/** A moved clip snaps by whichever of its edges is nearer a point. */
export function snapMove(start: number, length: number, points: number[], tol: number): number {
  const a = snapTo(start, points, tol), b = snapTo(start + length, points, tol)
  if (!a.snapped && !b.snapped) return Math.max(0, start)
  if (a.snapped && (!b.snapped || Math.abs(a.t - start) <= Math.abs(b.t - start - length))) return Math.max(0, a.t)
  return Math.max(0, b.t - length)
}

// ── What is seen at a moment ──────────────────────────────────────────────

export interface DrawItem {
  clip: SeqClip
  /** Source time (clamped into the medium). */
  src: number
  alpha: number
  /** Added to what is under it (crossfades), instead of drawn over it. */
  add?: boolean
  /** Only this part of the frame, as fractions [x0, y0, x1, y1] (wipes). */
  rect?: [number, number, number, number]
}

export interface FillItem {
  fill: string
  alpha: number
}

export type FrameItem = DrawItem | FillItem
export const isFill = (i: FrameItem): i is FillItem => 'fill' in i

export interface TrackFrame {
  track: string
  items: FrameItem[]
}

function clampSrc(s: Sequence, c: SeqClip, t: number): number {
  const lim = sourceLimit(s, c)
  return Math.max(0, Math.min(sourceAt(c, t), lim < Infinity ? lim - 1e-3 : Infinity))
}

/** The transition window around a cut: [from, to]. */
export function transitionWindow(s: Sequence, tr: SeqTransition): { a: SeqClip; b: SeqClip; from: number; to: number } | null {
  const a = s.clips.find((c) => c.id === tr.clip)
  const b = a && nextClip(s, a)
  if (!a || !b) return null
  const e = clipEnd(a)
  return { a, b, from: e - tr.duration / 2, to: e + tr.duration / 2 }
}

/**
 * What each video track shows at timeline time t, bottom track first. Each
 * track is drawn on its own (crossfades add the two clips there) and then
 * laid over the tracks below.
 */
export function framePlan(s: Sequence, t: number): TrackFrame[] {
  const out: TrackFrame[] = []
  const video = s.tracks.filter((tr) => tr.kind === 'video')
  for (let i = video.length - 1; i >= 0; i--) {
    const track = video[i]
    if (track.hidden) continue
    const items: FrameItem[] = []
    let inTransition = false
    for (const tr of s.transitions) {
      const w = transitionWindow(s, tr)
      if (!w || w.a.track !== track.id || t < w.from || t >= w.to) continue
      inTransition = true
      const p = clamp((t - w.from) / (w.to - w.from), 0, 1)
      const A: DrawItem = { clip: w.a, src: clampSrc(s, w.a, t), alpha: 1 }
      const B: DrawItem = { clip: w.b, src: clampSrc(s, w.b, t), alpha: 1 }
      if (tr.kind === 'crossfade') items.push({ ...A, alpha: 1 - p, add: true }, { ...B, alpha: p, add: true })
      else if (tr.kind === 'wipe') {
        const d = tr.direction ?? 'left'
        const rect: [number, number, number, number] =
          d === 'left' ? [1 - p, 0, 1, 1] : d === 'right' ? [0, 0, p, 1] : d === 'up' ? [0, 1 - p, 1, 1] : [0, 0, 1, p]
        items.push(A, { ...B, rect })
      } else {
        const fill = tr.kind === 'dip-white' ? '#ffffff' : '#000000'
        if (p < 0.5) items.push(A, { fill, alpha: p * 2 })
        else items.push(B, { fill, alpha: (1 - p) * 2 })
      }
      break
    }
    if (!inTransition) {
      const c = s.clips.find((x) => x.track === track.id && x.start <= t + 1e-9 && t < clipEnd(x))
      if (c) items.push({ clip: c, src: clampSrc(s, c, t), alpha: 1 })
    }
    if (items.length) out.push({ track: track.id, items })
  }
  return out
}

/** The document's own time for a document clip's source time (loops or holds at the end). */
export function docTime(src: number, duration: number, loop: boolean): number {
  if (duration <= 0) return 0
  if (src <= duration) return Math.max(0, src)
  return loop ? src % duration : duration
}

// ── What is heard ─────────────────────────────────────────────────────────

/** One sound to play: a clip's medium from `offset`, between timeline times `at` and `until`. */
export interface MixSource {
  clip: string
  media: string
  at: number
  until: number
  /** Source seconds at `at`. */
  offset: number
  rate: number
  /** Gain over timeline time, piecewise linear: [time, gain] pairs, sorted. */
  gain: [number, number][]
}

/** The clips' sound (sounds, and videos with sound) as a list of scheduled sources. */
export function mixPlan(s: Sequence): MixSource[] {
  const out: MixSource[] = []
  for (const c of s.clips) {
    const track = s.tracks.find((t) => t.id === c.track)
    const media = c.media ? s.media[c.media] : undefined
    if (!track || !media?.hasAudio || c.kind === 'image' || c.kind === 'doc' || c.muted || track.muted) continue
    const g = (track.volume ?? 1) * c.volume
    if (g <= 0) continue
    // Transitions on a video track cross the sound too: a crossfade or wipe overlaps the two, a dip fades each to the cut.
    const into = s.transitions.find((tr) => {
      const a = s.clips.find((x) => x.id === tr.clip)
      return a && nextClip(s, a)?.id === c.id
    })
    const outOf = s.transitions.find((tr) => tr.clip === c.id && !!nextClip(s, c))
    const ramps: { from: number; to: number; up: boolean }[] = []
    let at = c.start, until = clipEnd(c)
    if (into) {
      const half = into.duration / 2
      if (into.kind === 'crossfade' || into.kind === 'wipe') {
        at = c.start - half
        ramps.push({ from: c.start - half, to: c.start + half, up: true })
      } else ramps.push({ from: c.start, to: c.start + half, up: true })
    }
    if (outOf) {
      const half = outOf.duration / 2
      if (outOf.kind === 'crossfade' || outOf.kind === 'wipe') {
        until = clipEnd(c) + half
        ramps.push({ from: clipEnd(c) - half, to: clipEnd(c) + half, up: false })
      } else ramps.push({ from: clipEnd(c) - half, to: clipEnd(c), up: false })
    }
    if (c.fadeIn > 0) ramps.push({ from: c.start, to: c.start + c.fadeIn, up: true })
    if (c.fadeOut > 0) ramps.push({ from: clipEnd(c) - c.fadeOut, to: clipEnd(c), up: false })
    // The sound can't start before its source does, or go past its end.
    at = Math.max(at, c.start - c.in / c.speed)
    until = Math.min(until, c.start + (media.length - c.in) / c.speed)
    if (until - at <= 1e-4) continue
    const level = (t: number): number => {
      let v = 1
      for (const r of ramps) {
        const u = clamp((t - r.from) / Math.max(1e-6, r.to - r.from), 0, 1)
        v = Math.min(v, r.up ? u : 1 - u)
      }
      return g * v
    }
    const times = new Set<number>([at, until])
    for (const r of ramps) {
      // Ramps are straight; extra points where two overlap keep their minimum close.
      for (let k = 0; k <= 8; k++) times.add(r.from + ((r.to - r.from) * k) / 8)
    }
    const gain = [...times]
      .filter((t) => t >= at - 1e-9 && t <= until + 1e-9)
      .sort((x, y) => x - y)
      .map((t): [number, number] => [r3(t), Math.round(level(t) * 10000) / 10000])
    out.push({ clip: c.id, media: media.id, at: r3(at), until: r3(until), offset: r3(sourceAt(c, at)), rate: c.speed, gain })
  }
  return out.sort((a, b) => a.at - b.at)
}

/** A source's gain at timeline time t (0 outside it). */
export function gainAt(src: MixSource, t: number): number {
  if (t < src.at || t > src.until) return 0
  const g = src.gain
  if (!g.length) return 0
  if (t <= g[0][0]) return g[0][1]
  for (let i = 1; i < g.length; i++) {
    if (t <= g[i][0]) {
      const [t0, v0] = g[i - 1], [t1, v1] = g[i]
      return t1 - t0 < 1e-9 ? v1 : v0 + ((v1 - v0) * (t - t0)) / (t1 - t0)
    }
  }
  return g[g.length - 1][1]
}

// ── Saving and reading back ───────────────────────────────────────────────

/** A saved sequence, keeping only what hangs together. */
export function readSequence(raw: unknown): Sequence | undefined {
  const r = raw as Partial<Sequence> | null
  if (!r || typeof r !== 'object' || !Array.isArray(r.tracks)) return undefined
  const s: Sequence = { tracks: [], clips: [], transitions: [], media: {} }
  const ids = new Set<string>()
  for (const t of r.tracks as Partial<SeqTrack>[]) {
    if (!t || typeof t.id !== 'string' || ids.has(t.id) || (t.kind !== 'video' && t.kind !== 'audio')) continue
    ids.add(t.id)
    s.tracks.push({
      id: t.id.slice(0, 16),
      kind: t.kind,
      name: typeof t.name === 'string' ? t.name.slice(0, 40) : t.id,
      ...(t.muted === true ? { muted: true } : {}),
      ...(t.hidden === true && t.kind === 'video' ? { hidden: true } : {}),
      ...(isNum(t.volume) && t.volume !== 1 ? { volume: clamp(t.volume, 0, 2) } : {})
    })
  }
  for (const kind of ['video', 'audio'] as const) {
    if (!s.tracks.some((t) => t.kind === kind)) {
      const t = emptySequence().tracks.find((x) => x.kind === kind)!
      if (kind === 'video') s.tracks.unshift(t)
      else s.tracks.push(t)
    }
  }
  for (const [id, m] of Object.entries((r.media ?? {}) as Record<string, Partial<SeqMedia>>)) {
    if (!m || (m.kind !== 'video' && m.kind !== 'image' && m.kind !== 'audio')) continue
    s.media[id] = {
      id,
      kind: m.kind,
      name: typeof m.name === 'string' ? m.name.slice(0, 120) : 'Media',
      mime: typeof m.mime === 'string' ? m.mime : '',
      length: isNum(m.length) ? clamp(m.length, 0, 36000) : 0,
      width: isNum(m.width) ? clamp(Math.round(m.width), 0, 16384) : 0,
      height: isNum(m.height) ? clamp(Math.round(m.height), 0, 16384) : 0,
      hasAudio: m.hasAudio === true,
      ...(Array.isArray(m.peaks) ? { peaks: m.peaks.filter(isNum).map((p) => clamp(p, 0, 1)).slice(0, 20000) } : {}),
      ...(isNum(m.peakRate) ? { peakRate: clamp(m.peakRate, 1, 100) } : {})
    }
  }
  const clipIds = new Set<string>()
  for (const c of (Array.isArray(r.clips) ? r.clips : []) as Partial<SeqClip>[]) {
    if (!c || typeof c.id !== 'string' || clipIds.has(c.id) || !ids.has(String(c.track))) continue
    if (c.kind !== 'video' && c.kind !== 'image' && c.kind !== 'doc' && c.kind !== 'audio') continue
    if (c.kind !== 'doc' && (typeof c.media !== 'string' || !s.media[c.media])) continue
    const track = s.tracks.find((t) => t.id === c.track)!
    if (track.kind !== trackKindOf(c.kind) || !isNum(c.start) || !isNum(c.length) || c.length < MIN_CLIP) continue
    clipIds.add(c.id)
    s.clips.push({
      id: c.id,
      track: track.id,
      kind: c.kind,
      ...(c.kind !== 'doc' ? { media: c.media } : {}),
      name: typeof c.name === 'string' ? c.name.slice(0, 80) : 'Clip',
      start: clamp(c.start, 0, SEQ_MAX),
      length: clamp(c.length, MIN_CLIP, SEQ_MAX),
      in: isNum(c.in) ? clamp(c.in, 0, 36000) : 0,
      speed: isNum(c.speed) ? clamp(c.speed, 0.1, 10) : 1,
      volume: isNum(c.volume) ? clamp(c.volume, 0, 2) : 1,
      fadeIn: isNum(c.fadeIn) ? clamp(c.fadeIn, 0, SEQ_MAX) : 0,
      fadeOut: isNum(c.fadeOut) ? clamp(c.fadeOut, 0, SEQ_MAX) : 0,
      ...(c.muted === true ? { muted: true } : {})
    })
  }
  // Overlapping clips (a hand-edited file) keep the first one.
  for (const t of s.tracks) {
    let end = -Infinity
    for (const c of trackClips(s, t.id)) {
      if (c.start < end - EPS) s.clips = s.clips.filter((x) => x.id !== c.id)
      else end = clipEnd(c)
    }
  }
  for (const tr of (Array.isArray(r.transitions) ? r.transitions : []) as Partial<SeqTransition>[]) {
    if (!tr || typeof tr.clip !== 'string' || !(TRANSITIONS as readonly string[]).includes(String(tr.kind)) || !isNum(tr.duration)) continue
    s.transitions.push({
      id: typeof tr.id === 'string' ? tr.id : seqId('tr'),
      clip: tr.clip,
      kind: tr.kind as TransitionKind,
      duration: clamp(tr.duration, MIN_CLIP, 10),
      ...(tr.kind === 'wipe' ? { direction: (WIPE_DIRECTIONS as readonly string[]).includes(String(tr.direction)) ? (tr.direction as WipeDirection) : 'left' } : {})
    })
  }
  return normalize(s)
}

/** The sequence as the read tool shows it. */
export function describeSequence(s: Sequence | undefined, at?: number): Record<string, unknown> {
  if (!s) return { sequence: null }
  const info: Record<string, unknown> = {
    end: r3(sequenceEnd(s)),
    tracks: s.tracks.map((t) => ({
      id: t.id,
      kind: t.kind,
      name: t.name,
      ...(t.muted ? { muted: true } : {}),
      ...(t.hidden ? { hidden: true } : {}),
      ...(t.volume !== undefined && t.volume !== 1 ? { volume: t.volume } : {}),
      clips: trackClips(s, t.id).map((c) => ({
        id: c.id,
        kind: c.kind,
        name: c.name,
        start: r3(c.start),
        end: r3(clipEnd(c)),
        in: r3(c.in),
        out: r3(sourceAt(c, clipEnd(c))),
        ...(c.speed !== 1 ? { speed: c.speed } : {}),
        ...(c.volume !== 1 ? { volume: c.volume } : {}),
        ...(c.fadeIn ? { fade_in: c.fadeIn } : {}),
        ...(c.fadeOut ? { fade_out: c.fadeOut } : {}),
        ...(c.muted ? { muted: true } : {}),
        ...(c.media ? { media: c.media } : {})
      }))
    })),
    transitions: s.transitions.map((tr) => {
      const w = transitionWindow(s, tr)
      return { id: tr.id, from_clip: tr.clip, to_clip: w?.b.id, kind: tr.kind, duration: tr.duration, ...(tr.direction ? { direction: tr.direction } : {}), ...(w ? { from: r3(w.from), to: r3(w.to) } : {}) }
    }),
    media: Object.values(s.media).map((m) => ({ id: m.id, kind: m.kind, name: m.name, length: r3(m.length), width: m.width, height: m.height, sound: m.hasAudio }))
  }
  if (at !== undefined) {
    const mix = mixPlan(s)
    info.at = {
      time: r3(at),
      picture: framePlan(s, at).map((f) => ({
        track: f.track,
        items: f.items.map((i) => (isFill(i) ? { fill: i.fill, alpha: r3(i.alpha) } : { clip: i.clip.id, source_time: r3(i.src), alpha: r3(i.alpha), ...(i.rect ? { rect: i.rect.map(r3) } : {}) }))
      })),
      sound: mix.filter((m) => at >= m.at && at <= m.until).map((m) => ({ clip: m.clip, source_time: r3(m.offset + (at - m.at) * m.rate), gain: r3(gainAt(m, at)) }))
    }
  }
  return info
}
