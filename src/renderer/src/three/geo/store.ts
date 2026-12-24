// The scene's geometry graphs. A graph is kept under a name made from what is
// in it and never changes: an edit makes another, so undo steps (which hold
// only names) stay small and objects can share one. Files carry the graphs
// their objects use (SceneData.graphs).

import { cleanGeoGraph, type GeoGraph } from './graph'
import { hash } from './eval'
import './nodes'

const store = new Map<string, GeoGraph>()

export function addGraph(g: GeoGraph): string {
  const id = `geo-${hash(JSON.stringify(g)).slice(0, 16)}`
  if (!store.has(id)) store.set(id, g)
  return id
}
export const getGraph = (id: string | undefined): GeoGraph | undefined => (id ? store.get(id) : undefined)
/** The same, and whether it is new here. */
export function tryGraph(g: GeoGraph): { id: string; fresh: boolean } {
  const n = store.size, id = addGraph(g)
  return { id, fresh: store.size > n }
}
/** For the steps of a slider being dragged: nothing refers to them any more. */
export const dropGraph = (id: string): void => void store.delete(id)

export function saveGraphs(ids: Iterable<string>): Record<string, GeoGraph> {
  const out: Record<string, GeoGraph> = {}
  for (const id of ids) {
    const g = store.get(id)
    if (g) out[id] = g
  }
  return out
}

export function loadGraphs(saved: unknown): void {
  if (!saved || typeof saved !== 'object') return
  for (const [id, raw] of Object.entries(saved)) {
    if (store.has(id)) continue
    try {
      store.set(id, cleanGeoGraph(raw))
    } catch (err) {
      console.warn(`A geometry graph couldn't be read: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
