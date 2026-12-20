// Loads Manifold, the solid-geometry library behind booleans and arrays. It is
// WebAssembly, so it arrives a moment after the app starts: geometry built
// before then leaves out the steps that need it, and every 3D layer is rebuilt
// once it is ready.

import Module from 'manifold-3d'
import wasmUrl from 'manifold-3d/manifold.wasm?url'
import type { ManifoldToplevel } from 'manifold-3d'

let lib: ManifoldToplevel | null = null
let loading: Promise<ManifoldToplevel> | null = null
let failure: Error | null = null
const waiting = new Set<() => void>()

/** Manifold, once it has loaded; null before. */
export function manifoldNow(): ManifoldToplevel | null {
  return lib
}

/** Why Manifold couldn't load, if it couldn't. */
export function manifoldError(): Error | null {
  return failure
}

export function loadManifold(): Promise<ManifoldToplevel> {
  if (!loading) {
    loading = Module({ locateFile: () => wasmUrl })
      .then((m) => {
        m.setup()
        lib = m
        for (const fn of [...waiting]) fn()
        return m
      })
      .catch((err: unknown) => {
        failure = err instanceof Error ? err : new Error(String(err))
        throw failure
      })
  }
  return loading
}

/** Calls `fn` when Manifold has loaded (now, if it already has). */
export function onManifold(fn: () => void): () => void {
  if (lib) {
    fn()
    return () => {}
  }
  waiting.add(fn)
  void loadManifold().catch(() => {})
  return () => waiting.delete(fn)
}
