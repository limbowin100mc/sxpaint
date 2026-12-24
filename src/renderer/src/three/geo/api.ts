// Geometry nodes for the AI: make a graph, change it, set its sliders, ask what
// it did. Everything waits for the graph to be worked out, so the answer says
// what came of it.

import { Box3, Euler, Matrix4, Vector3 } from 'three'
import { makePrimitive } from '../objects'
import type { SceneLayer } from '../scene-layer'
import { commitSceneEdit, sceneEdit } from '../state'
import { DEFAULT_TILT, type ModifierData, type ObjectData } from '../types'
import { addGraph, getGraph } from './store'
import { cleanInputs, editGraph, graphOut, graphStep, graphStepOf, graphSteps, inputsOut, patchStep, readGraph, swapGraph, usersOf, type GraphOp } from './edit'
import { makeReal } from './real'
import { newUid, type ColorReader, type GeoGraph } from './graph'
import type { GeoResult } from './host'

export interface GraphSpec {
  id?: string
  step?: string
  graph?: unknown
  ready?: string
  ops?: GraphOp[]
  inputs?: Record<string, unknown>
  /** Change it for this object only. */
  own?: boolean
  remove?: boolean
  /** Turns what the graph made into ordinary models. */
  real?: boolean
  on?: boolean
  /** New objects: pixels its longest side takes. */
  size?: number
}

/** How much room what a graph made takes, in its own pixels. */
export function resultBox(r: GeoResult): Box3 {
  const box = new Box3(), one = new Box3(), v = new Vector3(), m = new Matrix4()
  for (const p of r.parts) {
    const at = p.geometry.getAttribute('position')
    if (!at?.count) continue
    if (!p.geometry.boundingBox) p.geometry.computeBoundingBox()
    if (!p.copies) {
      box.union(p.geometry.boundingBox!)
      continue
    }
    const n = p.copies.length / 16, exact = n * at.count < 1_500_000
    for (let i = 0; i < n; i++) {
      m.fromArray(p.copies, i * 16)
      if (exact) for (let k = 0; k < at.count; k++) box.expandByPoint(v.fromBufferAttribute(at, k).applyMatrix4(m))
      else box.union(one.copy(p.geometry.boundingBox!).applyMatrix4(m))
    }
  }
  return box
}

/** Gives the step a graph nobody shares. */
export function makeOwn(scene: SceneLayer, o: ObjectData, step: ModifierData): void {
  const g = getGraph(step.graph)
  if (g) sceneEdit(scene, 'Make the graph its own', () => patchStep(scene, o.id, step.id, { graph: addGraph({ ...g, id: newUid() }) }))
}

const r1 = (v: number): number => Math.round(v * 10) / 10

/** What came of it, in few words: how much there is, how big, how long it took, what went wrong. */
function report(g: GeoGraph, r: GeoResult): Record<string, unknown> {
  const c = r.counts, box = resultBox(r), size = box.isEmpty() ? null : box.getSize(new Vector3()), name = (path: string): string => path
  const slow = Object.entries(r.reports).filter(([, x]) => x.fresh && x.ms >= 5).sort((a, b) => b[1].ms - a[1].ms).slice(0, 5)
  const wrong = Object.entries(r.reports).flatMap(([k, x]) => [...(x.error ? [`${name(k)}: ${x.error}`] : []), ...(x.warnings ?? []).map((w) => `${name(k)}: ${w}`)])
  const triangles = r.parts.reduce((n, p) => n + ((p.geometry.index?.count ?? 0) / 3) * (p.copies ? p.copies.length / 16 : 1), 0)
  return {
    graph: g.name, nodes: g.nodes.length,
    ...(c.points ? { points: c.points } : {}), ...(c.faces ? { faces: c.faces } : {}), ...(c.curves ? { curves: c.curves } : {}), ...(c.copies ? { copies: c.copies } : {}), triangles,
    ...(size ? { size: { width: r1(size.x), height: r1(size.y), depth: r1(size.z) }, bottom: r1(box.min.y), top: r1(box.max.y) } : { empty: 'The graph made nothing to show.' }),
    ms: Math.round(r.ms), ...(slow.length ? { slowest: Object.fromEntries(slow.map(([k, x]) => [name(k), `${Math.round(x.ms)} ms`])) } : {}),
    ...(wrong.length ? { notes: wrong.slice(0, 12) } : {}), ...(r.issues.length && !wrong.length ? { notes: r.issues.slice(0, 12) } : {})
  }
}

async function settled(scene: SceneLayer, id: string, step: string): Promise<GeoResult | null> {
  scene.render()
  await scene.shapesReady()
  return scene.graphState(id, step)?.result ?? null
}

/** Makes an object that is nothing but its graph: as big as what it makes, with that in the middle of where it goes. */
export async function newGraphObject(scene: SceneLayer, spec: GraphSpec, at: { x: number; y: number; z?: number }, look: Partial<ObjectData>, color?: ColorReader, rotation?: ObjectData['rotation']): Promise<ObjectData> {
  let g = readGraph(spec, color)
  if (spec.ops) g = editGraph(g, spec.ops, color)
  const o = makePrimitive(scene, 'cube', at, { w: 200, h: 200, d: 200 }, { color: look.color ?? '#c8ccd2', finish: look.finish ?? 'soft-plastic', z: at.z, rotation: rotation ?? { ...DEFAULT_TILT.cube } })
  Object.assign(o, look, { name: look.name ?? g.name })
  const step = graphStepOf(o, g, spec.inputs, color)
  o.modifiers = [step]
  const before = scene.snapshot()
  scene.addObject(o)
  const r = await settled(scene, o.id, step.id), box = r && resultBox(r)
  if (box && !box.isEmpty()) {
    const s = box.getSize(new Vector3()), c = box.getCenter(new Vector3()), k = spec.size ? spec.size / Math.max(s.x, s.y, s.z, 1) : 1, now = scene.getObject(o.id)!
    const base = { w: Math.max(1, s.x), h: Math.max(1, s.y), d: Math.max(1, s.z) }
    const turn = new Euler(now.rotation.x, now.rotation.y, now.rotation.z), off = c.multiplyScalar(k).applyEuler(turn)
    // The object's own shape is that size already, if the graph asks for it.
    const reads = scene.graphReadsSelf(o.id, step.id)
    if (!reads) patchStep(scene, o.id, step.id, { base })
    scene.updateObject(o.id, { size: reads ? { w: now.size.w * k, h: now.size.h * k, d: now.size.d * k } : { w: base.w * k, h: base.h * k, d: base.d * k }, position: { x: now.position.x - off.x, y: now.position.y + off.y, z: now.position.z - off.z } })
    await scene.shapesReady()
  }
  commitSceneEdit(scene, `Add ${g.name.toLowerCase()}`, before)
  return scene.getObject(o.id)!
}

/** Puts a graph on an object, or changes the one that is there. */
export async function changeGraph(scene: SceneLayer, o: ObjectData, spec: GraphSpec, color?: ColorReader): Promise<Record<string, unknown>> {
  const has = graphSteps(o).length > 0, fresh = spec.graph !== undefined || !!spec.ready
  let step: ModifierData
  if (spec.real) {
    graphStep(o, spec.step)
    return { ...(await makeReal(scene, o.id)) }
  }
  if (spec.remove) {
    const gone = graphStep(o, spec.step)
    sceneEdit(scene, 'Remove geometry nodes', () => scene.updateObject(o.id, { modifiers: o.modifiers!.length > 1 ? o.modifiers!.filter((m) => m.id !== gone.id) : undefined }))
    scene.render()
    return { id: o.id, removed: gone.id }
  }
  if (!has || (fresh && spec.step === 'new')) {
    let g = readGraph(spec, color)
    if (spec.ops) g = editGraph(g, spec.ops, color)
    step = graphStepOf(o, g, spec.inputs, color)
    sceneEdit(scene, 'Add geometry nodes', () => scene.updateObject(o.id, { modifiers: [...(o.modifiers ?? []), step] }))
  } else {
    step = graphStep(o, spec.step)
    const old = getGraph(step.graph) ?? readGraph({}, color)
    let g = fresh ? readGraph(spec, color) : old
    if (spec.ops) g = editGraph(g, spec.ops, color)
    if (spec.own && g === old) g = { ...g, id: newUid() }
    const inputs = spec.inputs && cleanInputs(g, spec.inputs, color)
    sceneEdit(scene, g === old ? 'Set geometry inputs' : 'Change geometry nodes', () => {
      if (g !== old) swapGraph(scene, o, step, g, spec.own || fresh)
      if (inputs || spec.on !== undefined) {
        const now = graphStep(scene.getObject(o.id)!, step.id)
        patchStep(scene, o.id, step.id, { ...(inputs ? { inputs: { ...now.inputs, ...inputs } } : {}), ...(spec.on !== undefined ? { enabled: spec.on ? undefined : false } : {}) })
      }
    })
  }
  return tellGraph(scene, o.id, step.id)
}

/** The state of an object's graph once it is worked out. */
export async function tellGraph(scene: SceneLayer, id: string, stepId?: string, more?: { graph?: boolean; node?: string }): Promise<Record<string, unknown>> {
  const step = graphStep(scene.getObject(id)!, stepId), r = await settled(scene, id, step.id), g = getGraph(step.graph)
  if (!g) return { id, step: step.id, notes: ['The graph is missing from the file.'] }
  const shared = usersOf(scene, step.graph!).filter((u) => u.object.id !== id).map((u) => u.object.id)
  const out: Record<string, unknown> = {
    id, step: step.id, ...(step.enabled === false ? { on: false } : {}), inputs: inputsOut(g, step), ...(shared.length ? { shared_with: shared } : {}),
    result: r ? report(g, r) : { empty: step.enabled === false ? 'The step is turned off.' : 'Nothing came of it yet.' }
  }
  if (more?.graph) out.graph = graphOut(g)
  if (r && more) {
    if (r.attributes.length) out.values = r.attributes
    const want = more.node
    out.node_reports = Object.fromEntries(Object.entries(r.reports).filter(([k]) => !want || k === want || k.startsWith(`${want}/`)).slice(0, 120).map(([k, x]) => [k, { ms: r1(x.ms), ...(x.counts ? Object.fromEntries(Object.entries(x.counts).filter(([, v]) => v)) : {}), ...(x.error ? { error: x.error } : {}), ...(x.warnings?.length ? { warnings: x.warnings } : {}) }]))
  }
  return out
}
