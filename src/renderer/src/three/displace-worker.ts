// Raises surfaces away from the UI thread (three/relief.ts sends the jobs).

import { heightSize, heightsOf, raiseSurface, surfaceMeasure, type HeightSource, type Raised, type RaiseMesh, type RaiseSettings } from './displace'

export interface RaiseJob {
  mesh: RaiseMesh
  source: HeightSource
  /** Names the source, so its heights are kept while only the amount or the shape changes. */
  sourceKey: string
  settings: RaiseSettings
}

export interface RaiseAnswer {
  id: number
  raised?: Raised | null
  error?: string
}

/** One job, start to end: also what runs on the UI thread when a picture can't wait. */
export function runRaise({ mesh, source, sourceKey, settings }: RaiseJob): Raised | null {
  const size = source.given?.size ?? source.size ?? heightSize(surfaceMeasure(mesh, settings.size).perUv, settings.detail / settings.scale)
  return raiseSurface(mesh, heightsOf(source, size, sourceKey), settings)
}

const port = globalThis as unknown as { document?: unknown; onmessage: ((e: MessageEvent<RaiseJob & { id: number }>) => void) | null; postMessage?: (m: RaiseAnswer, transfer: Transferable[]) => void }

// Imported by the window too, for runRaise: only a worker listens.
if (typeof port.document === 'undefined' && typeof port.postMessage === 'function') {
  port.onmessage = ({ data }) => {
    try {
      const r = runRaise(data)
      const parts = r ? [r.position, r.normal, r.uv, r.index, r.chunks, ...(r.recipe ? [r.recipe.from, r.recipe.share, r.recipe.place, r.recipe.lift] : [])] : []
      port.postMessage!({ id: data.id, raised: r }, [...new Set(parts.map((a) => a.buffer))] as Transferable[])
    } catch (err) {
      port.postMessage!({ id: data.id, error: err instanceof Error ? err.message : String(err) }, [])
    }
  }
}
