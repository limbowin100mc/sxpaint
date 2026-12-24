// Actions (reusable clips of bone motion), the pose library, and strips that
// play actions on rigs. Actions live on the document and name bones by name,
// so one clip plays on every rig whose bones are called the same (auto-rigged
// characters, mocap mapped to them). All edits are one undo step each.

import { editor } from '../engine/editor'
import { newId } from '../engine/geom'
import type { Layer } from '../engine/layer'
import { DEFAULT_EASE, isEase, type EaseId } from './easing'
import {
  ACTION_PROPS, MAX_DURATION, OBJ_DEFS, actionChannel, objKey, sampleScene, sampleTrack, stripLength,
  type ActionData, type Keyframe, type ObjProp, type StripData, type Tracks
} from './model'
import { parseBvh, retarget, type Bvh, type RigBone } from './bvh'
import * as M from './motion'
import { beatAt } from './audio'

const r3 = (n: number): number => Math.round(n * 1000) / 1000
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

export class ClipError extends Error {}
const bad = (msg: string): never => {
  throw new ClipError(msg)
}

/** The rig's layer and its bones (id and name), from the 3D side. */
export interface RigInfo {
  layer: Layer
  id: string
  name: string
  bones: { id: string; name: string; pose: Record<ObjProp, number> }[]
  /** Sets resting pose values (one undo step on the 3D side). */
  setPose(values: { bone: string; prop: ObjProp; v: number }[]): void
  /** The bones at rest in the rig's own axes (x right, y up, z toward the viewer), for retargeting. */
  rest: RigBone[]
  /** Turns IK off on these bones (one undo step on the 3D side). */
  ikOff(boneIds: string[]): void
  /** Bones with IK on, and the bones their chains bend. */
  ik: { bone: string; chain: string[] }[]
}

let rigLookup: ((id: string) => RigInfo | null) | null = null

/** three/channels.ts tells clips how to find rigs. */
export function registerRigLookup(fn: (id: string) => RigInfo | null): void {
  rigLookup = fn
}

function rigOf(id: string | undefined, where = 'rig'): RigInfo {
  if (!id) bad(`${where} is required: the rig's id (rig_3d lists rigs).`)
  const r = rigLookup?.(String(id))
  if (!r) bad(`${where}: there is no rig "${id}".`)
  return r!
}

const actions = (): ActionData[] => M.doc().actions ?? []

function actionRef(ref: string | undefined, where: string, kind?: 'action' | 'pose'): ActionData {
  const s = String(ref ?? '').trim()
  const list = actions().filter((a) => !kind || a.kind === kind)
  const a = list.find((x) => x.id === s) ?? list.find((x) => x.name.toLowerCase() === s.toLowerCase())
  if (!a) bad(`${where}: there is no ${kind ?? 'action'} "${s}" (${list.map((x) => x.name).join(', ') || 'none yet'}).`)
  return a!
}

function uniqueName(name: string): string {
  const base = name.trim().slice(0, 80) || 'Action'
  const taken = new Set(actions().map((a) => a.name.toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`
}

function setActions(list: ActionData[]): void {
  const d = M.doc()
  d.actions = list.length ? list : undefined
}

/** Left and right swapped in a bone name: hand.L ↔ hand.R, arm_l ↔ arm_r, Left ↔ Right. */
export function mirrorName(name: string): string {
  const swaps: [RegExp, (m: string) => string][] = [
    [/([._\- ])([LlRr])$/, (m) => m[0] + ({ L: 'R', R: 'L', l: 'r', r: 'l' } as Record<string, string>)[m[1]]],
    [/^([LlRr])([._\- ])/, (m) => ({ L: 'R', R: 'L', l: 'r', r: 'l' } as Record<string, string>)[m[0]] + m[1]],
    [/(Left|Right|left|right|LEFT|RIGHT)/, (m) => ({ Left: 'Right', Right: 'Left', left: 'right', right: 'left', LEFT: 'RIGHT', RIGHT: 'LEFT' } as Record<string, string>)[m]]
  ]
  for (const [re, f] of swaps) if (re.test(name)) return name.replace(re, f)
  return name
}

/** A mirrored value: across the middle, turns about y and z and shifts in x change sign. */
export function mirrorValue(prop: ObjProp, v: number): number {
  return prop === 'rotation_y' || prop === 'rotation_z' || prop === 'x' ? -v : v
}

/** An action with left and right swapped. */
export function mirrorChannels(channels: Tracks): Tracks {
  const out: Tracks = {}
  for (const [key, keys] of Object.entries(channels)) {
    const ch = actionChannel(key)
    if (!ch || !keys) continue
    out[`${mirrorName(ch.bone)}:${ch.prop}`] = keys.map((k) => ({ ...k, id: newId('k'), v: mirrorValue(ch.prop, k.v) }))
  }
  return out
}

export interface ActionKeySpec {
  bone?: string
  property?: string
  time?: number
  value?: number
  ease?: string
}

export interface StripSpec {
  id?: string
  action?: string
  rig?: string
  start?: number
  /** Start on this beat of the soundtrack (from 0) instead of a time. */
  start_beat?: number
  /** Stretch one pass of the clip to this many beats (sets speed). */
  beats?: number
  repeat?: number
  speed?: number
  influence?: number
  blend_in?: number
  blend_out?: number
  mode?: 'replace' | 'add'
  hold?: number
  muted?: boolean
}

export interface ClipsRequest {
  rig?: string
  /** An action from the rig's bone keyframes between from and to. */
  capture?: { name?: string; from?: number; to?: number; remove_keys?: boolean }
  /** An action from keyframes given here (bone names, times from 0). */
  define?: { name?: string; length?: number; keys?: ActionKeySpec[]; mirror_of?: string }
  /** The rig's pose now (keyframes, strips and static pose) into the pose library. */
  save_pose?: { name?: string; bones?: string[] }
  /** A library pose onto the rig: keyed at `time`, or as its resting pose. */
  apply_pose?: { pose?: string; time?: number; beat?: number; influence?: number; mirror?: boolean; bones?: string[]; ease?: string }
  /** An action's keyframes onto the rig's timeline from `time` (or a soundtrack beat). */
  paste?: { action?: string; time?: number; beat?: number; mirror?: boolean }
  strips?: { add?: StripSpec[]; update?: StripSpec[]; remove?: string[] }
  /** Motion capture (BVH text; the bridge reads `path` into it) retargeted onto the rig as an action. */
  import_bvh?: {
    text?: string
    name?: string
    fps?: number
    root_motion?: boolean
    scale?: number
    map?: Record<string, string>
    from?: number
    to?: number
    tolerance?: number
    /** Also play it on the rig from this time. */
    start?: number
    repeat?: number
    /** Leave the rig's IK on (it would pin the legs to their controls). */
    keep_ik?: boolean
  }
  rename?: { action?: string; name?: string }[]
  delete?: string[]
}

/** Puts ready-made actions (an imported model's animations) in the document; returns them with the names they got. */
export function addActions(list: Omit<ActionData, 'id'>[]): ActionData[] {
  const made: ActionData[] = []
  M.batch('Add actions', () => {
    for (const a of list) {
      const one = { ...a, id: newId('act'), name: uniqueName(a.name) }
      made.push(one)
      setActions([...actions(), one])
    }
  })
  return made
}

function actionOut(a: ActionData): Record<string, unknown> {
  const bones = new Set(Object.keys(a.channels).map((k) => actionChannel(k)?.bone).filter(Boolean))
  return { id: a.id, name: a.name, kind: a.kind, ...(a.kind === 'action' ? { length: r3(a.length) } : {}), bones: bones.size, channels: Object.keys(a.channels).length }
}

function stripOut(s: StripData): Record<string, unknown> {
  const a = actions().find((x) => x.id === s.action)
  return {
    id: s.id,
    action: a?.name ?? s.action,
    rig: s.rig,
    start: r3(s.start),
    end: r3(s.start + stripLength(s, a)),
    ...(s.repeat !== undefined ? { repeat: s.repeat } : {}),
    ...(s.speed !== undefined ? { speed: s.speed } : {}),
    ...(s.influence !== undefined ? { influence: s.influence } : {}),
    ...(s.blendIn ? { blend_in: s.blendIn } : {}),
    ...(s.blendOut ? { blend_out: s.blendOut } : {}),
    ...(s.mode === 'add' ? { mode: 'add' } : {}),
    ...(s.hold !== undefined ? { hold: s.hold } : {}),
    ...(s.muted ? { muted: true } : {})
  }
}

/** A time from seconds or a soundtrack beat; null when neither is given. */
function whenOf(o: { time?: number; beat?: number }, where: string): number | null {
  if (o.beat !== undefined) {
    if (o.time !== undefined) bad(`${where}: give time or beat, not both.`)
    if (!isNum(o.beat)) bad(`${where}.beat must be a number.`)
    const t = beatAt(o.beat)
    if (t === null) bad(`${where}.beat needs a soundtrack with beats (soundtrack { path }).`)
    if (t! < 0 || t! > MAX_DURATION) bad(`${where}: beat ${o.beat} falls at ${Math.round(t! * 1000) / 1000} s, outside the timeline.`)
    return Math.round(t! * 1000) / 1000
  }
  if (o.time === undefined) return null
  if (!isNum(o.time) || o.time < 0 || o.time > MAX_DURATION) bad(`${where}.time must be seconds from 0 to ${MAX_DURATION}.`)
  return o.time
}

/** Which beat (fractional) a timeline time falls on. */
function beatIndex(t: number): number {
  const beats = editor.motion.audio?.beats ?? []
  if (beats.length < 2) return 0
  if (t <= beats[0]) return (t - beats[0]) / (beats[1] - beats[0])
  for (let i = 0; i < beats.length - 1; i++) if (t < beats[i + 1]) return i + (t - beats[i]) / (beats[i + 1] - beats[i])
  const n = beats.length - 1
  return n + (t - beats[n]) / (beats[n] - beats[n - 1])
}

function stripPatch(spec: StripSpec, old: StripData | null, rig: RigInfo | null, where: string): StripData {
  const num = (v: unknown, name: string, lo: number, hi: number): number | undefined => {
    if (v === undefined) return undefined
    if (!isNum(v) || v < lo || v > hi) bad(`${where}.${name} must be a number from ${lo} to ${hi}.`)
    return v as number
  }
  const action = spec.action !== undefined ? actionRef(spec.action, `${where}.action`).id : old?.action
  if (!action) bad(`${where}.action is required: an action or pose name.`)
  const rigId = spec.rig !== undefined ? rigOf(spec.rig, `${where}.rig`).id : old?.rig ?? rig?.id
  if (!rigId) bad(`${where}.rig is required.`)
  const out: StripData = {
    id: old?.id ?? newId('strip'),
    action: action!,
    rig: rigId!,
    start: num(spec.start, 'start', -MAX_DURATION, MAX_DURATION) ?? old?.start ?? M.currentTime()
  }
  if (spec.start_beat !== undefined || spec.beats !== undefined) {
    if (!editor.motion.audio?.beats?.length) bad(`${where}: start_beat and beats need a soundtrack with beats (soundtrack { path }).`)
  }
  if (spec.start_beat !== undefined) {
    if (spec.start !== undefined) bad(`${where}: give start or start_beat, not both.`)
    const b = num(spec.start_beat, 'start_beat', -10000, 100000)!
    out.start = Math.round(beatAt(b)! * 1000) / 1000
  }
  if (spec.beats !== undefined) {
    if (spec.speed !== undefined) bad(`${where}: give speed or beats, not both.`)
    const nb = num(spec.beats, 'beats', 0.01, 100000)!
    const a = actions().find((x) => x.id === action)
    if (!a || a.kind !== 'action' || !(a.length > 0)) bad(`${where}.beats fits an action's length to the beat; a pose has no length (use hold).`)
    // Beats from where the strip starts, so a tempo change is followed.
    const b0 = beatIndex(out.start)
    const span = beatAt(b0 + nb)! - out.start
    if (!(span > 0)) bad(`${where}.beats: the beats run out there.`)
    spec = { ...spec, speed: Math.round((a!.length / span) * 10000) / 10000 }
  }
  const set = <K extends keyof StripData>(k: K, v: StripData[K] | undefined, keep: StripData[K] | undefined): void => {
    const x = v ?? keep
    if (x !== undefined) out[k] = x
  }
  set('repeat', num(spec.repeat, 'repeat', 0.01, 1000), old?.repeat)
  set('speed', num(spec.speed, 'speed', 0.01, 100), old?.speed)
  set('influence', num(spec.influence, 'influence', 0, 1), old?.influence)
  set('blendIn', num(spec.blend_in, 'blend_in', 0, MAX_DURATION), old?.blendIn)
  set('blendOut', num(spec.blend_out, 'blend_out', 0, MAX_DURATION), old?.blendOut)
  set('hold', num(spec.hold, 'hold', 0.01, MAX_DURATION), old?.hold)
  if (spec.mode !== undefined && spec.mode !== 'replace' && spec.mode !== 'add') bad(`${where}.mode is replace or add.`)
  const mode = spec.mode ?? old?.mode
  if (mode === 'add') out.mode = 'add'
  if ((spec.muted ?? old?.muted) === true) out.muted = true
  return out
}

/** The rig's bone values at time t, as the viewer sees them (strips, keyframes and drivers on the static pose). */
function poseAt(rig: RigInfo, t: number): Map<string, Record<ObjProp, number>> {
  const anim = rig.layer.motion ? sampleScene(rig.layer.motion, t, M.doc()) : null
  const out = new Map<string, Record<ObjProp, number>>()
  for (const b of rig.bones) {
    const a = anim?.objects[b.id] ?? {}
    const v = { ...b.pose }
    for (const p of ACTION_PROPS) if (a[p] !== undefined) v[p] = a[p]!
    out.set(b.id, v)
  }
  return out
}

function boneFilter(rig: RigInfo, names: string[] | undefined, where: string): Set<string> | null {
  if (!names?.length) return null
  return new Set(
    names.map((n, i) => {
      const b = rig.bones.find((x) => x.id === n) ?? rig.bones.find((x) => x.name.toLowerCase() === n.toLowerCase())
      if (!b) bad(`${where}[${i}]: "${n}" is not a bone of ${rig.name}.`)
      return b!.name.toLowerCase()
    })
  )
}

export function clipsCall(req: ClipsRequest): Record<string, unknown> {
  const rig = req.rig ? rigOf(req.rig) : null
  const pendingStrips: StripSpec[] = []
  const made: Record<string, unknown>[] = []
  let keyed = 0
  M.batch('Clips', () => {
    let list = actions().map((a) => a)
    if (req.capture) {
      const c = req.capture
      if (!rig) bad('capture needs rig.')
      const tracks = rig!.layer.motion?.tracks ?? {}
      const channels: Tracks = {}
      let first = Infinity, last = -Infinity
      for (const b of rig!.bones) for (const p of ACTION_PROPS) for (const k of tracks[objKey(b.id, p)] ?? []) {
        first = Math.min(first, k.t)
        last = Math.max(last, k.t)
      }
      if (!Number.isFinite(first)) bad(`capture: ${rig!.name} has no bone keyframes to make a clip from. Key bones with animate_layer first.`)
      const from = isNum(c.from) ? c.from : first
      const to = isNum(c.to) ? c.to : last
      if (!(to > from)) bad('capture: to must be after from.')
      for (const b of rig!.bones) {
        for (const p of ACTION_PROPS) {
          const key = objKey(b.id, p)
          const keys = tracks[key]
          if (!keys?.length) continue
          const inside = keys.filter((k) => k.t >= from - 1e-6 && k.t <= to + 1e-6)
          // The clip starts and ends on the curve even without a key exactly there.
          const out: Keyframe[] = inside.map((k) => ({ ...k, id: newId('k'), t: r3(k.t - from) }))
          if (!out.length || out[0].t > 1e-6) out.unshift({ id: newId('k'), t: 0, v: sampleTrack(keys, from), ease: DEFAULT_EASE })
          if (out[out.length - 1].t < to - from - 1e-6) out.push({ id: newId('k'), t: r3(to - from), v: sampleTrack(keys, to), ease: DEFAULT_EASE })
          channels[`${b.name}:${p}`] = out
          if (c.remove_keys) {
            const rest = keys.filter((k) => !(k.t >= from - 1e-6 && k.t <= to + 1e-6))
            if (rest.length) tracks[key] = rest
            else delete tracks[key]
          }
        }
      }
      const a: ActionData = { id: newId('act'), name: uniqueName(c.name ?? `${rig!.name} action`), kind: 'action', length: r3(to - from), channels }
      list.push(a)
      made.push(actionOut(a))
    }
    if (req.define) {
      const d = req.define
      let channels: Tracks = {}
      let length = 0
      let kind: 'action' | 'pose' = 'action'
      if (d.mirror_of) {
        const src = actionRef(d.mirror_of, 'define.mirror_of')
        channels = mirrorChannels(src.channels)
        length = src.length
        kind = src.kind
      } else {
        if (!d.keys?.length) bad('define.keys is required: [{ bone, property, time, value }], bone names, times from 0.')
        d.keys!.forEach((k, i) => {
          const where = `define.keys[${i}]`
          const bone = String(k.bone ?? '').trim()
          if (!bone) bad(`${where}.bone is required (a bone name).`)
          const prop = String(k.property ?? '') as ObjProp
          if (!(ACTION_PROPS as readonly string[]).includes(prop)) bad(`${where}.property must be one of ${ACTION_PROPS.join(', ')}.`)
          if (!isNum(k.time) || k.time < 0 || k.time > MAX_DURATION) bad(`${where}.time must be seconds from 0.`)
          if (!isNum(k.value)) bad(`${where}.value must be a number.`)
          if (k.ease !== undefined && !isEase(k.ease)) bad(`${where}.ease is not a known easing.`)
          const def = OBJ_DEFS[prop]
          const track = (channels[`${bone}:${prop}`] ??= [])
          const t = r3(k.time!)
          const at = track.findIndex((x) => Math.abs(x.t - t) < 1e-6)
          const key: Keyframe = { id: newId('k'), t, v: Math.max(def.min, Math.min(def.max, k.value!)), ease: (k.ease as EaseId) ?? DEFAULT_EASE }
          if (at >= 0) track[at] = key
          else track.push(key)
          length = Math.max(length, t)
        })
        for (const keys of Object.values(channels)) keys?.sort((a, b) => a.t - b.t)
      }
      if (isNum(d.length)) length = Math.max(length, d.length)
      if (kind === 'action' && !(length > 0)) bad('define: an action needs keys at more than one time, or a length.')
      const a: ActionData = { id: newId('act'), name: uniqueName(d.name ?? 'Action'), kind, length: r3(length), channels }
      list.push(a)
      made.push(actionOut(a))
    }
    if (req.import_bvh) {
      const b = req.import_bvh
      if (!rig) bad('import_bvh needs rig.')
      if (typeof b.text !== 'string' || !b.text.trim()) bad('import_bvh needs path (a .bvh file) or text.')
      let bvh: Bvh
      try {
        bvh = parseBvh(b.text!)
      } catch (e) {
        return bad(`import_bvh: ${e instanceof Error ? e.message : String(e)}`)
      }
      const res = retarget(bvh, rig!.rest, { fps: b.fps, rootMotion: b.root_motion === true, scale: b.scale, map: b.map, from: b.from, to: b.to, tolerance: b.tolerance })
      if (res.length > MAX_DURATION) bad(`import_bvh: the capture is ${res.length} s; the timeline holds ${MAX_DURATION} s. Give from and to.`)
      const a: ActionData = { id: newId('act'), name: uniqueName(b.name ?? 'Mocap'), kind: 'action', length: res.length, channels: res.channels }
      list.push(a)
      made.push({ ...actionOut(a), mapped: res.mapped, frames: res.frames, ...(Object.keys(res.mapped).length < rig!.bones.length ? { unmapped: rig!.bones.map((x) => x.name).filter((n) => !res.mapped[n]) } : {}) })
      if (!b.keep_ik) {
        // IK would pin mapped limbs to their controls: turn it off where the capture moves the chain.
        const moved = new Set(Object.keys(res.mapped).map((n) => n.toLowerCase()))
        const off = rig!.ik.filter((k) => k.chain.some((c) => moved.has(c.toLowerCase()))).map((k) => k.bone)
        if (off.length) {
          rig!.ikOff(off)
          made.push({ note: `IK turned off on ${off.length} bone${off.length === 1 ? '' : 's'} so the capture moves the limbs (keep_ik keeps it).` })
        }
      }
      if (b.start !== undefined) {
        if (!isNum(b.start)) bad('import_bvh.start must be seconds.')
        pendingStrips.push({ action: a.id, rig: rig!.id, start: b.start, ...(b.repeat !== undefined ? { repeat: b.repeat } : {}) })
      }
    }
    if (req.save_pose) {
      if (!rig) bad('save_pose needs rig.')
      const only = boneFilter(rig!, req.save_pose.bones, 'save_pose.bones')
      const now = poseAt(rig!, M.currentTime())
      const channels: Tracks = {}
      for (const b of rig!.bones) {
        if (only && !only.has(b.name.toLowerCase())) continue
        const v = now.get(b.id)!
        for (const p of ACTION_PROPS) channels[`${b.name}:${p}`] = [{ id: newId('k'), t: 0, v: r3(v[p]), ease: DEFAULT_EASE }]
      }
      const a: ActionData = { id: newId('act'), name: uniqueName(req.save_pose.name ?? 'Pose'), kind: 'pose', length: 0, channels }
      list.push(a)
      made.push(actionOut(a))
    }
    for (const [i, r] of (req.rename ?? []).entries()) {
      const a = actionRef(r.action, `rename[${i}].action`)
      if (!r.name?.trim()) bad(`rename[${i}].name is required.`)
      const name = r.name!.trim().slice(0, 80)
      if (list.some((x) => x !== a && x.name.toLowerCase() === name.toLowerCase())) bad(`rename[${i}]: there is already an action called "${name}".`)
      list = list.map((x) => (x === a ? { ...x, name } : x))
    }
    setActions(list)
    if (req.apply_pose || req.paste) {
      if (!rig) bad(`${req.apply_pose ? 'apply_pose' : 'paste'} needs rig.`)
      const byName = new Map(rig!.bones.map((b) => [b.name.toLowerCase(), b]))
      const keys: M.KeyInput[] = []
      if (req.apply_pose) {
        const ap = req.apply_pose
        const pose = actionRef(ap.pose, 'apply_pose.pose')
        const only = boneFilter(rig!, ap.bones, 'apply_pose.bones')
        const w = isNum(ap.influence) ? Math.max(0, Math.min(1, ap.influence)) : 1
        if (ap.ease !== undefined && !isEase(ap.ease)) bad('apply_pose.ease is not a known easing.')
        const channels = ap.mirror ? mirrorChannels(pose.channels) : pose.channels
        const t = whenOf(ap, 'apply_pose')
        const now = poseAt(rig!, t ?? M.currentTime())
        const statics: { bone: string; prop: ObjProp; v: number }[] = []
        for (const [key, track] of Object.entries(channels)) {
          const ch = actionChannel(key)
          const b = ch && byName.get(ch.bone.toLowerCase())
          if (!ch || !b || !track?.length || (only && !only.has(b.name.toLowerCase()))) continue
          const cur = now.get(b.id)![ch.prop]
          const v = r3(cur + (sampleTrack(track, 0) - cur) * w)
          if (t !== null) keys.push({ key: objKey(b.id, ch.prop), t, v, ...(ap.ease ? { ease: ap.ease as EaseId } : {}) })
          else statics.push({ bone: b.id, prop: ch.prop, v })
        }
        if (!keys.length && !statics.length) bad(`apply_pose: "${pose.name}" names none of ${rig!.name}'s bones.`)
        if (statics.length) rig!.setPose(statics)
        keyed += keys.length
      }
      if (req.paste) {
        const p = req.paste
        const a = actionRef(p.action, 'paste.action')
        const channels = p.mirror ? mirrorChannels(a.channels) : a.channels
        const t0 = whenOf(p, 'paste') ?? M.currentTime()
        for (const [key, track] of Object.entries(channels)) {
          const ch = actionChannel(key)
          const b = ch && byName.get(ch.bone.toLowerCase())
          if (!ch || !b || !track) continue
          for (const k of track) keys.push({ key: objKey(b.id, ch.prop), t: t0 + k.t, v: k.v, ease: k.ease })
        }
        if (!keys.length) bad(`paste: "${a.name}" names none of ${rig!.name}'s bones.`)
        const end = Math.max(...keys.map((k) => k.t))
        if (end > M.doc().duration) M.setDoc({ duration: Math.min(MAX_DURATION, end) })
        keyed += keys.length
      }
      if (keys.length) M.addKeys(rig!.layer, keys)
    }
    if (pendingStrips.length) {
      const add = [...pendingStrips, ...(req.strips?.add ?? [])]
      req = { ...req, strips: { ...(req.strips ?? {}), add } }
    }
    if (req.strips) {
      const s = req.strips
      // Strips live on the rig's layer; updates find theirs by id.
      const layerOf = (id: string): Layer | null => {
        for (const l of editor.layers) if (l.motion?.strips?.some((x) => x.id === id)) return l
        return null
      }
      for (const [i, id] of (s.remove ?? []).entries()) {
        const l = layerOf(id)
        if (!l) bad(`strips.remove[${i}]: there is no strip "${id}".`)
        l!.motion!.strips = l!.motion!.strips!.filter((x) => x.id !== id)
        if (!l!.motion!.strips.length) delete l!.motion!.strips
      }
      for (const [i, u] of (s.update ?? []).entries()) {
        const l = u.id ? layerOf(u.id) : null
        if (!l) bad(`strips.update[${i}].id: there is no strip "${u.id ?? ''}".`)
        const strips = l!.motion!.strips!
        const at = strips.findIndex((x) => x.id === u.id)
        if (u.rig !== undefined && rigOf(u.rig).layer !== l) bad(`strips.update[${i}].rig: a strip stays on its own layer; remove it and add a new one.`)
        strips[at] = stripPatch(u, strips[at], null, `strips.update[${i}]`)
      }
      for (const [i, a] of (s.add ?? []).entries()) {
        const r = a.rig ? rigOf(a.rig, `strips.add[${i}].rig`) : rig
        if (!r) bad(`strips.add[${i}].rig is required (or give rig).`)
        const strip = stripPatch(a, null, r, `strips.add[${i}]`)
        const m = M.ensure(r!.layer)
        ;(m.strips ??= []).push(strip)
        if (m.strips.length > 500) bad('At most 500 strips on a layer.')
        const end = strip.start + stripLength(strip, actions().find((x) => x.id === strip.action))
        if (end > M.doc().duration) M.setDoc({ duration: Math.min(MAX_DURATION, Math.ceil(end * 100) / 100) })
      }
    }
    if (req.delete?.length) {
      const gone = new Set(req.delete.map((d, i) => actionRef(d, `delete[${i}]`).id))
      setActions(actions().filter((a) => !gone.has(a.id)))
      for (const l of editor.layers) {
        if (!l.motion?.strips) continue
        l.motion.strips = l.motion.strips.filter((x) => !gone.has(x.action))
        if (!l.motion.strips.length) delete l.motion.strips
      }
    }
  })
  return listClips(made, keyed)
}

export function listClips(made: Record<string, unknown>[] = [], keyed = 0): Record<string, unknown> {
  const strips = editor.layers.flatMap((l) => (l.motion?.strips ?? []).map((s) => ({ layer: l.id, ...stripOut(s) })))
  return {
    actions: actions().filter((a) => a.kind === 'action').map(actionOut),
    poses: actions().filter((a) => a.kind === 'pose').map(actionOut),
    strips,
    ...(made.length ? { made } : {}),
    ...(keyed ? { keyed } : {})
  }
}

export const mirror = { name: mirrorName, value: mirrorValue }
