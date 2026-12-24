// Edits to the sequence, each one undo step: from the timeline's Sequence
// view (drags, the split button, delete) and from the AI bridge
// (edit_sequence, a list of operations applied as one step; get_sequence).

import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { createCanvas, ctx2d } from '../engine/geom'
import * as M from './motion'
import {
  SeqError, TRANSITIONS, WIPE_DIRECTIONS, addClip, addTrack, describeSequence, emptySequence, moveClip, removeClip, removeTrack, setClipProps,
  setTrackProps, setTransition, splitClips, trimClip, type ClipKind, type PlaceMode, type SeqMedia, type Sequence, type TransitionKind, type WipeDirection
} from './sequence'
import { MediaError, importMedia, programFrame, sequence, useSeqUi } from './sequence-play'

export class SequenceInputError extends Error {}
const bad = (msg: string): never => {
  throw new SequenceInputError(msg)
}

/** Records a new sequence as one undo step. */
function commitSeq(label: string, next: Sequence | undefined): void {
  M.edit(label, () => {
    editor.motion = { ...editor.motion, sequence: next }
  })
}

const current = (): Sequence => sequence() ?? emptySequence()

/** One edit from the interface: a toast instead of a throw when it can't be done. */
export function seqEdit(label: string, fn: (s: Sequence) => Sequence): boolean {
  try {
    commitSeq(label, fn(current()))
    return true
  } catch (err) {
    if (err instanceof SeqError) {
      ui().toast(err.message, 'error')
      return false
    }
    throw err
  }
}

/** Opens the timeline on the Sequence view. */
export function showSequence(on = true): void {
  if (on) M.openMotion()
  useSeqUi.setState({ view: on })
}

/** Adds files from the file picker at the end of the right tracks (one undo step). */
export async function pickMedia(): Promise<void> {
  const api = window.sxpaint
  if (!api) return
  const f = await api.openFile([{ name: 'Videos, pictures and sounds', extensions: ['mp4', 'm4v', 'webm', 'mov', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'] }])
  if (!f?.path) return
  try {
    const media = await importMedia(f.path)
    const kind: ClipKind = media.kind === 'audio' ? 'audio' : media.kind
    commitSeq(`Add ${media.name}`, addClip(current(), { kind, media }).seq)
    showSequence()
  } catch (err) {
    ui().toast(`Couldn't add ${f.name}. ${(err as Error).message}`, 'error')
  }
}

export function addDocClip(): void {
  if (seqEdit('Add the animation as a clip', (s) => addClip(s, { kind: 'doc', docLength: editor.motion.duration }).seq)) showSequence()
}

/** Splits the selected clips at the playhead, or every clip under it. */
export function splitAtPlayhead(): void {
  const t = M.useMotion.getState().time
  const sel = useSeqUi.getState().selected
  const s = current()
  const under = sel.filter((id) => {
    const c = s.clips.find((x) => x.id === id)
    return c && c.start < t && c.start + c.length > t
  })
  seqEdit('Split clips', (x) => splitClips(x, t, under.length ? under : undefined).seq)
}

export function deleteSelected(ripple: boolean): void {
  const sel = useSeqUi.getState().selected
  if (!sel.length) return
  if (seqEdit(ripple ? 'Ripple delete' : 'Delete clips', (s) => sel.reduce((acc, id) => (acc.clips.some((c) => c.id === id) ? removeClip(acc, id, ripple) : acc), s))) useSeqUi.setState({ selected: [] })
}

// ── The bridge ────────────────────────────────────────────────────────────

type Params = Record<string, unknown>
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const opt = (v: unknown, what: string): number | undefined => {
  if (v === undefined || v === null) return undefined
  if (!isNum(v)) bad(`${what} must be a number.`)
  return v as number
}
const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v))

const OPS = ['add_clip', 'add_track', 'remove_track', 'move', 'trim', 'split', 'remove', 'set_transition', 'set_audio', 'set_speed', 'set_track', 'clear'] as const

/** "$2" stands for what operation 2 made (its clip, its right half, or its track). */
function resolve(v: unknown, made: (string | undefined)[], at: number): string | undefined {
  const s = str(v)
  if (!s || !/^\$\d+$/.test(s)) return s
  const i = Number(s.slice(1))
  if (i >= at) bad(`"${s}" refers to operation ${i}, which comes later: only earlier ones can be named this way.`)
  if (!made[i]) bad(`"${s}": operation ${i} made no clip or track.`)
  return made[i]
}

function place(v: unknown): PlaceMode | undefined {
  if (v === undefined) return undefined
  if (v !== 'error' && v !== 'insert' && v !== 'overwrite') bad('mode is "error" (the default: refuse to cover a clip), "insert" or "overwrite".')
  return v as PlaceMode
}

/**
 * edit_sequence: operations in order, as one undo step. Files are read first;
 * if any operation fails, nothing changes.
 */
export async function sequenceCall(p: Params): Promise<Record<string, unknown>> {
  const ops = p.ops as Params[]
  if (!Array.isArray(ops) || !ops.length) bad(`ops lists the edits, e.g. [{ "op": "add_clip", "path": "C:/clips/intro.mp4" }]. Operations: ${OPS.join(', ')}.`)
  if (ops.length > 200) bad('At most 200 operations a call.')
  // Read every file first (slow, and nothing to undo).
  const media: (SeqMedia | undefined)[] = []
  for (const [i, raw] of ops.entries()) {
    if (raw?.op === 'add_clip' && raw.path !== undefined) {
      try {
        media[i] = await importMedia(String(raw.path))
      } catch (err) {
        if (err instanceof MediaError) bad(`ops[${i}] (add_clip): ${err.message}`)
        throw err
      }
    }
  }
  let s = current()
  const made: (string | undefined)[] = []
  const done: Record<string, unknown>[] = []
  for (const [i, raw] of ops.entries()) {
    const o = (raw ?? {}) as Params
    const op = String(o.op ?? '')
    const clipRef = (key = 'clip'): string => resolve(o[key], made, i) ?? bad(`${key} is required: a clip id (get_sequence lists them, or "$<n>" for the clip operation n added).`)
    try {
      switch (op) {
        case 'add_clip': {
          const m = media[i]
          const source = str(o.source)
          if (!m && source !== 'document') bad('add_clip needs path (a video, picture or sound file) or source: "document" (a clip of this canvas\'s animation).')
          const track = resolve(o.track, made, i)
          const onAudio = track !== undefined && s.tracks.find((t) => t.id === track)?.kind === 'audio'
          const kind: ClipKind = !m ? 'doc' : m.kind === 'audio' || onAudio ? 'audio' : m.kind
          const r = addClip(s, {
            kind,
            media: m,
            track,
            start: opt(o.start, 'start'),
            in: opt(o.in, 'in'),
            length: opt(o.length, 'length'),
            speed: opt(o.speed, 'speed'),
            volume: opt(o.volume, 'volume'),
            fadeIn: opt(o.fade_in, 'fade_in'),
            fadeOut: opt(o.fade_out, 'fade_out'),
            name: str(o.name),
            mode: place(o.mode),
            docLength: editor.motion.duration
          })
          s = r.seq
          made[i] = r.clip.id
          done.push({ op, clip: r.clip.id, track: r.clip.track, start: r.clip.start, end: Math.round((r.clip.start + r.clip.length) * 1000) / 1000 })
          break
        }
        case 'add_track': {
          const kind = o.kind === 'audio' ? 'audio' : o.kind === 'video' ? 'video' : bad('add_track needs kind: "video" or "audio".')
          const r = addTrack(s, { kind, name: str(o.name) })
          s = r.seq
          made[i] = r.track.id
          done.push({ op, track: r.track.id })
          break
        }
        case 'remove_track': {
          const id = resolve(o.track, made, i) ?? bad('remove_track needs track.')
          s = removeTrack(s, id)
          done.push({ op, track: id })
          break
        }
        case 'move': {
          const id = clipRef()
          if (o.start === undefined && o.track === undefined) bad('move needs start (timeline seconds) and/or track.')
          s = moveClip(s, id, { start: opt(o.start, 'start'), track: resolve(o.track, made, i), mode: place(o.mode) })
          made[i] = id
          done.push({ op, clip: id })
          break
        }
        case 'trim': {
          const id = clipRef()
          s = trimClip(s, id, { start: opt(o.start, 'start'), end: opt(o.end, 'end') })
          made[i] = id
          done.push({ op, clip: id })
          break
        }
        case 'split': {
          const time = opt(o.time, 'time') ?? M.useMotion.getState().time
          const one = o.clip !== undefined ? [clipRef()] : undefined
          const r = splitClips(s, time, one)
          s = r.seq
          made[i] = r.made[0]?.right
          done.push({ op, time, made: r.made })
          break
        }
        case 'remove': {
          const id = clipRef()
          s = removeClip(s, id, o.ripple === true)
          done.push({ op, clip: id, ...(o.ripple === true ? { ripple: true } : {}) })
          break
        }
        case 'set_transition': {
          const id = clipRef()
          const kind = str(o.kind) ?? 'crossfade'
          if (kind !== 'none' && !(TRANSITIONS as readonly string[]).includes(kind)) bad(`kind is one of ${TRANSITIONS.join(', ')}, or "none" to remove it.`)
          const dir = str(o.direction)
          if (dir !== undefined && !(WIPE_DIRECTIONS as readonly string[]).includes(dir)) bad(`direction is one of ${WIPE_DIRECTIONS.join(', ')} (where the edge travels).`)
          s = setTransition(s, { clip: id, kind: kind as TransitionKind | 'none', duration: opt(o.duration, 'duration'), direction: dir as WipeDirection | undefined })
          done.push({ op, clip: id, kind })
          break
        }
        case 'set_audio': {
          const props = { volume: opt(o.volume, 'volume'), fadeIn: opt(o.fade_in, 'fade_in'), fadeOut: opt(o.fade_out, 'fade_out'), muted: typeof o.muted === 'boolean' ? o.muted : undefined }
          if (o.track !== undefined && o.clip === undefined) {
            if (props.fadeIn !== undefined || props.fadeOut !== undefined) bad('fade_in and fade_out are set on clips; a track takes volume and muted.')
            const id = resolve(o.track, made, i)!
            s = setTrackProps(s, id, { volume: props.volume, muted: props.muted })
            done.push({ op, track: id })
          } else {
            const id = clipRef()
            s = setClipProps(s, id, props)
            done.push({ op, clip: id })
          }
          break
        }
        case 'set_speed': {
          const id = clipRef()
          s = setClipProps(s, id, { speed: opt(o.speed, 'speed') ?? bad('set_speed needs speed (0.1 to 10; 0.5 is half speed).') })
          done.push({ op, clip: id })
          break
        }
        case 'set_track': {
          const id = resolve(o.track, made, i) ?? bad('set_track needs track.')
          s = setTrackProps(s, id, { hidden: typeof o.hidden === 'boolean' ? o.hidden : undefined, muted: typeof o.muted === 'boolean' ? o.muted : undefined, volume: opt(o.volume, 'volume'), name: str(o.name) })
          done.push({ op, track: id })
          break
        }
        case 'clear':
          s = emptySequence()
          done.push({ op })
          break
        default:
          bad(`"${op}" is not an operation. Operations: ${OPS.join(', ')}.`)
      }
    } catch (err) {
      if (err instanceof SeqError || err instanceof SequenceInputError) bad(`ops[${i}] (${op || 'no op'}): ${err.message} Nothing was changed.`)
      throw err
    }
  }
  const label = typeof p.label === 'string' && p.label ? p.label.slice(0, 60) : ops.length === 1 ? `Sequence: ${String(ops[0]?.op ?? 'edit').replace('_', ' ')}` : 'Edit sequence'
  // An empty sequence with the starting tracks is no sequence at all.
  commitSeq(label, s.clips.length || s.tracks.length > 2 ? s : undefined)
  if (p.show === true) showSequence()
  return { done, ...describeSequence(editor.motion.sequence), timeline: { duration: editor.motion.duration, playhead_range: M.span() } }
}

/** get_sequence: the tracks, clips and transitions; with time, what is seen and heard then (and a picture with image). */
export async function sequenceInfo(p: Params): Promise<Record<string, unknown>> {
  const s = sequence()
  const time = opt(p.time, 'time')
  const info: Record<string, unknown> = {
    ...describeSequence(s, time),
    view_open: M.useMotion.getState().open && useSeqUi.getState().view,
    playhead: M.useMotion.getState().time,
    animation_duration: editor.motion.duration
  }
  if (p.image === true) {
    if (!s?.clips.length) bad('The sequence is empty: there is no picture to show yet.')
    const max = Math.max(64, Math.min(2048, opt(p.max_size, 'max_size') ?? 512))
    const k = Math.min(1, max / Math.max(editor.width, editor.height))
    const w = Math.max(1, Math.round(editor.width * k)), h = Math.max(1, Math.round(editor.height * k))
    const frame = await programFrame(time ?? M.useMotion.getState().time, w, h)
    const out = createCanvas(w, h)
    ctx2d(out).drawImage(frame, 0, 0)
    info.image = { data: out.toDataURL('image/png').split(',')[1], mimeType: 'image/png' }
  }
  return info
}
