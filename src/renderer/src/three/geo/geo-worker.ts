// Works geometry graphs out beside the app, one at a time.

import Module from 'manifold-3d'
import opentype from 'opentype.js'
import type { Font } from 'opentype.js'
import { Bench, type GeoAnswer, type GeoJob } from './job'
import { simplifierReady } from './mesh'

export interface ToWorker {
  n: number
  job: GeoJob
  /** The solid tools' code, the first time a graph needs it. */
  wasm?: ArrayBuffer
  fonts?: Record<string, ArrayBuffer>
  /** Shapes and pieces nobody uses any more. */
  forget?: { shapes: string[]; pieces: number[] }
}
export interface FromWorker { n: number; answer?: GeoAnswer; error?: string }

const bench = new Bench()
const port = self as unknown as { onmessage: ((e: MessageEvent<ToWorker>) => void) | null; postMessage: (m: FromWorker) => void }
let last: Promise<void> = Promise.resolve()

port.onmessage = ({ data }) => {
  last = last.then(async () => {
    try {
      if (data.wasm) {
        const lib = await Module({ wasmBinary: data.wasm, locateFile: (name: string) => name } as never)
        lib.setup()
        bench.solids = lib
        // A cut left out for want of the tools is tried again.
        bench.cache.clear()
      }
      for (const [name, bytes] of Object.entries(data.fonts ?? {})) bench.fonts.set(name, (opentype as unknown as { parse(b: ArrayBuffer): Font }).parse(bytes))
      if (data.forget) {
        bench.forget(data.forget.shapes)
        for (const id of data.forget.pieces) bench.sent.delete(id)
      }
      await simplifierReady()
      const answer = bench.run(data.job)
      // Places of copies can belong to a kept result, so they are copied; so are pieces, which are made only once.
      port.postMessage({ n: data.n, answer })
    } catch (err) {
      port.postMessage({ n: data.n, error: err instanceof Error ? err.message : String(err) })
    }
  })
}
