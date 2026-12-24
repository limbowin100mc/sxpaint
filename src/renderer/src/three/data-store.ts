// Number arrays a scene needs but should not copy into every undo snapshot
// (skin weights). Each array is stored once, under an id made from its
// content, and saved with the scene as base64 (SceneData.data).

import { b64, unb64 } from './mesh-store'

const store = new Map<string, Float32Array>()

/** Stores an array (once per content) and returns its id. */
export function addData(a: Float32Array): string {
  let h = 2166136261
  const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619)
  const id = `d${(h >>> 0).toString(36)}${a.length.toString(36)}`
  if (!store.has(id)) store.set(id, a)
  return id
}

export function getData(id: string | undefined): Float32Array | undefined {
  return id ? store.get(id) : undefined
}

/** The arrays `ids` name, ready to save. Unknown ids are left out. */
export function saveData(ids: Iterable<string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of ids) {
    const a = store.get(id)
    if (a && !out[id]) out[id] = b64(a)
  }
  return out
}

/** Puts saved arrays back in the store. Damaged entries are skipped. */
export function loadData(saved: unknown): void {
  if (!saved || typeof saved !== 'object') return
  for (const [id, raw] of Object.entries(saved as Record<string, unknown>)) {
    if (store.has(id) || typeof raw !== 'string') continue
    try {
      const buf = unb64(raw)
      if (buf.byteLength % 4) continue
      store.set(id, new Float32Array(buf))
    } catch {
      // A damaged entry: the skin that uses it shows unbound.
    }
  }
}
