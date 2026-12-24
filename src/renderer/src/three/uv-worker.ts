// Unwraps models away from the window's own thread: finding and packing the
// islands of a large model takes seconds (uv-unwrap.ts sends the jobs).

import load from 'xatlas-wasm'
import { unwrapArrays, type UnwrapInput, type UnwrapOptions, type UnwrapOutput } from './uv-unwrap'

export interface UnwrapJob {
  id: number
  input: UnwrapInput
  options: UnwrapOptions
}

export interface UnwrapAnswer {
  id: number
  out?: UnwrapOutput
  error?: string
  /** xatlas itself didn't start here: the window has to do it. */
  noStart?: boolean
}

const port = self as unknown as { onmessage: (e: MessageEvent<UnwrapJob>) => void; postMessage(m: UnwrapAnswer, transfer?: Transferable[]): void }
const module = load().catch(() => null)

port.onmessage = async ({ data }) => {
  const { id, input, options } = data
  const xatlas = await module
  if (!xatlas) return port.postMessage({ id, noStart: true })
  try {
    const out = unwrapArrays(xatlas, input, options)
    const arrays = [out.positions, out.normals, out.colors, out.uvs, out.oldUvs, out.indices, out.source]
    port.postMessage({ id, out }, arrays.flatMap((a) => (a ? [a.buffer as ArrayBuffer] : [])))
  } catch (err) {
    port.postMessage({ id, error: err instanceof Error ? err.message : String(err) })
  }
}
