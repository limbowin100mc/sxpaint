// A test hand: capsules melted together, skinned with marching tetrahedra.

import { Vector3 } from 'three'

export function SDF_HAND(): { points: Float32Array; indices: number[]; tips: Record<string, Vector3>; wrist: Vector3; along: Vector3 } {
  const v = (x: number, y: number, z: number): Vector3 => new Vector3(x, y, z)
  const limbs: [Vector3, Vector3, number][] = [
    [v(0, -30, 0), v(0, 5, 0), 14], [v(-12, 25, 0), v(12, 25, 0), 9], [v(-8, 8, 0), v(8, 8, 0), 13]
  ]
  const tips: Record<string, Vector3> = {}
  const finger = (name: string, root: Vector3, mid: Vector3, tip: Vector3, r: number): void => {
    limbs.push([root, mid, r], [mid, tip, r * 0.9])
    tips[name] = tip.clone().add(tip.clone().sub(mid).normalize().multiplyScalar(r * 0.9))
  }
  finger('thumb', v(-14, 2, 2), v(-32, 18, 8), v(-38, 34, 14), 5.5)
  finger('index', v(-18, 28, 0), v(-22, 55, 2), v(-22, 72, 8), 4.6)
  finger('middle', v(-6, 30, 0), v(-7, 60, 2), v(-7, 80, 8), 4.8)
  finger('ring', v(6, 29, 0), v(8, 57, 2), v(8, 75, 8), 4.6)
  finger('pinky', v(17, 26, 0), v(22, 48, 2), v(23, 60, 7), 4)
  const ab = new Vector3(), ap = new Vector3()
  const f = (p: Vector3): number => {
    let s = 0
    for (const [a, b, r] of limbs) {
      ab.copy(b).sub(a)
      ap.copy(p).sub(a)
      const t = Math.max(0, Math.min(1, ap.dot(ab) / ab.lengthSq()))
      s += Math.exp(-(ap.addScaledVector(ab, -t).length() - r) * 2.2)
    }
    return -Math.log(s) / 2.2
  }
  const h = 2, lo = v(-52, -50, -20), n = [48, 76, 24]
  const id = (x: number, y: number, z: number): number => (z * n[1] + y) * n[0] + x
  const at = (i: number): Vector3 => v(lo.x + (i % n[0]) * h, lo.y + (Math.floor(i / n[0]) % n[1]) * h, lo.z + Math.floor(i / (n[0] * n[1])) * h)
  const val = new Float32Array(n[0] * n[1] * n[2])
  for (let i = 0; i < val.length; i++) val[i] = f(at(i))
  const points: number[] = [], indices: number[] = []
  const seen = new Map<string, number>()
  const cut = (a: number, b: number): number => {
    const key = a < b ? `${a},${b}` : `${b},${a}`
    let k = seen.get(key)
    if (k === undefined) {
      const p = at(a).lerp(at(b), val[a] / (val[a] - val[b]))
      seen.set(key, (k = points.length / 3))
      points.push(p.x, p.y, p.z)
    }
    return k
  }
  const tets = [[0, 5, 1, 6], [0, 1, 2, 6], [0, 2, 3, 6], [0, 3, 7, 6], [0, 7, 4, 6], [0, 4, 5, 6]]
  for (let z = 0; z < n[2] - 1; z++) for (let y = 0; y < n[1] - 1; y++) for (let x = 0; x < n[0] - 1; x++) {
    const c = [id(x, y, z), id(x + 1, y, z), id(x + 1, y + 1, z), id(x, y + 1, z), id(x, y, z + 1), id(x + 1, y, z + 1), id(x + 1, y + 1, z + 1), id(x, y + 1, z + 1)]
    for (const t of tets) {
      const q = t.map((k) => c[k])
      const inside = q.filter((i) => val[i] < 0), out = q.filter((i) => val[i] >= 0)
      if (inside.length === 1) indices.push(...out.map((o) => cut(inside[0], o)))
      else if (inside.length === 3) indices.push(...inside.map((i) => cut(i, out[0])))
      else if (inside.length === 2) {
        const [a, b, d, e] = [cut(inside[0], out[0]), cut(inside[0], out[1]), cut(inside[1], out[1]), cut(inside[1], out[0])]
        indices.push(a, b, d, a, d, e)
      }
    }
  }
  return { points: Float32Array.from(points), indices, tips, wrist: v(0, -12, 0), along: v(0, 22, 0) }
}
