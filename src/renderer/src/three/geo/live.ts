// Changing a graph, or a step's inputs, while something is dragged: the object
// follows every frame and the whole drag is one undo step.

import type { SceneLayer } from '../scene-layer'
import { commitSceneEdit, sceneEdit } from '../state'
import { graphSteps, patchStep, swapGraph } from './edit'
import { cleanGeoGraph, dropDeadEverywhere, type GeoGraph } from './graph'
import { dropGraph, getGraph, tryGraph } from './store'
import type { ModifierData, ObjectData } from '../types'

const stepNow = (scene: SceneLayer, object: string, step: string): { o: ObjectData; m: ModifierData } | null => {
  const o = scene.getObject(object), m = o && graphSteps(o).find((x) => x.id === step)
  return o && m ? { o, m } : null
}

/** Puts a changed graph in place, as one undo step. Throws a plain sentence when the graph can't be. */
export function commitGraph(scene: SceneLayer, object: string, step: string, next: GeoGraph, label: string): GeoGraph {
  const clean = cleanGeoGraph(dropDeadEverywhere(next)), at = stepNow(scene, object, step)
  if (at) sceneEdit(scene, label, () => void swapGraph(scene, at.o, at.m, clean))
  return clean
}

export class LiveGraph {
  private before = ''
  private first: GeoGraph | null = null
  private made = new Set<string>()
  private want: GeoGraph | null = null
  private raf = 0

  constructor(private scene: SceneLayer, private object: string, private step: string) {}

  get going(): boolean {
    return this.first !== null
  }

  start(): void {
    this.first = getGraph(stepNow(this.scene, this.object, this.step)?.m.graph) ?? null
    this.before = this.scene.snapshot()
  }

  to(next: GeoGraph): void {
    if (!this.first) return
    this.want = next
    this.raf ||= requestAnimationFrame(() => {
      this.raf = 0
      if (this.want) this.put(this.want)
      this.want = null
    })
  }

  private put(g: GeoGraph): void {
    const at = stepNow(this.scene, this.object, this.step)
    if (!at) return
    const { id, fresh } = tryGraph(g)
    if (fresh) this.made.add(id)
    swapGraph(this.scene, at.o, at.m, g)
  }

  /** Without a graph, everything goes back to how it was. */
  end(next: GeoGraph | null, label: string): void {
    const first = this.first
    if (!first) return
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.want = null
    this.first = null
    let last = first
    try {
      if (next) last = cleanGeoGraph(next)
    } finally {
      this.put(last)
      commitSceneEdit(this.scene, label, this.before)
      const kept = stepNow(this.scene, this.object, this.step)?.m.graph
      for (const id of this.made) if (id !== kept) dropGraph(id)
      this.made.clear()
    }
  }
}

/** The same for one input of a step. */
export class LiveInput {
  private before = ''
  private raf = 0
  private want: { v: unknown } | null = null
  private was: unknown

  constructor(private scene: SceneLayer, private object: string, private step: string, private name: string) {}

  private put(v: unknown): void {
    const at = stepNow(this.scene, this.object, this.step)
    if (!at) return
    const inputs = { ...at.m.inputs }
    if (v === undefined) delete inputs[this.name]
    else inputs[this.name] = v
    patchStep(this.scene, this.object, this.step, { inputs: Object.keys(inputs).length ? inputs : undefined })
  }

  start(): void {
    this.before = this.scene.snapshot()
    this.was = stepNow(this.scene, this.object, this.step)?.m.inputs?.[this.name]
  }

  to(v: unknown): void {
    this.want = { v }
    this.raf ||= requestAnimationFrame(() => {
      this.raf = 0
      if (this.want) this.put(this.want.v)
      this.want = null
    })
  }

  end(v: unknown | null): void {
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.want = null
    this.put(v === null ? this.was : v)
    commitSceneEdit(this.scene, `Change ${this.name.toLowerCase()}`, this.before)
  }

  set(v: unknown): void {
    sceneEdit(this.scene, `Change ${this.name.toLowerCase()}`, () => this.put(v))
  }
}
