// Runs one build script. The host (host.ts) starts a new worker for every run,
// made of this file's code followed by the script itself, so nothing is ever
// evaluated from text: the window's content rules (no network, no eval) hold
// for the script too, and a script that hangs is stopped with its worker.

import Module from 'manifold-3d'
import { makeKit, setSolids, type KitJob } from './kit'
import { formReady } from './form'

export interface WorkerJob extends KitJob {
  /** The solid-geometry library's bytes, when the script cuts or joins. */
  wasm?: ArrayBuffer
  /** The script makes blended forms. */
  forms?: boolean
}

type Scope = { __build?: (kit: Record<string, unknown>) => void; postMessage: (m: unknown, t?: Transferable[]) => void; onmessage: ((e: MessageEvent<WorkerJob>) => void) | null }
const scope = self as unknown as Scope
const post = scope.postMessage.bind(self)

/** A script needs none of these: it only makes shapes. */
function close(): void {
  for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'Worker', 'SharedWorker', 'importScripts', 'indexedDB', 'caches', 'BroadcastChannel', 'postMessage']) {
    for (let at: object | null = self; at; at = Object.getPrototypeOf(at) as object | null) {
      if (Object.prototype.hasOwnProperty.call(at, name)) try { Object.defineProperty(at, name, { value: undefined, configurable: false, writable: false }) } catch { /* fixed by the browser */ }
    }
  }
}

scope.onmessage = (e): void => {
  void (async () => {
    try {
      const { wasm, forms, ...job } = e.data
      if (forms) await formReady()
      if (wasm) {
        const lib = await Module({ wasmBinary: wasm, locateFile: (name: string) => name } as never)
        lib.setup()
        setSolids(lib)
      }
      close()
      const { kit, finish } = makeKit(job)
      scope.__build!(kit)
      const built = finish()
      post({ built }, built.meshes.flatMap((m) => [m.positions.buffer, m.normals.buffer, m.uvs.buffer, m.indices.buffer, ...(m.colors ? [m.colors.buffer] : [])]) as Transferable[])
    } catch (err) {
      post({ error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : '' })
    }
  })()
}
