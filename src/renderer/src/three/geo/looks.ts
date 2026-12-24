// The materials a graph gives its faces. On a face there is only room for a
// number, so each look gets one when it is first used, the same number for the
// same look; 0 is the object's own material.

export interface GeoLook {
  /** A material from the library, by name. */
  preset?: string
  /** The whole look of another object. */
  object?: string
  color?: string
  finish?: string
  roughness?: number
  metalness?: number
  clearcoat?: number
  transmission?: number
  glow?: number
}

const ids = new Map<string, number>()
const list: GeoLook[] = [{}]

export function lookId(l: GeoLook): number {
  const k = JSON.stringify(Object.entries(l).filter(([, v]) => v !== undefined && v !== '').sort(([a], [b]) => (a < b ? -1 : 1)))
  let id = ids.get(k)
  if (id === undefined) {
    ids.set(k, (id = list.length))
    list.push(l)
  }
  return id
}
export const lookOf = (id: number): GeoLook => list[Math.round(id)] ?? {}
