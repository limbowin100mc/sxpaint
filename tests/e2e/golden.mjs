// Image comparison for golden tests, with a tolerance: the high-quality 3D
// render averages jittered passes, and GPUs and drivers round differently.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { root } from './harness.mjs'

const require = createRequire(join(root, 'package.json'))
const sharp = require('sharp')

export const goldenDir = join(root, 'tests', 'golden')
export const actualDir = join(root, '.test', 'actual')

/** RGBA pixels of a PNG (a Buffer, or base64 text). */
export async function pixels(png) {
  const buf = typeof png === 'string' ? Buffer.from(png, 'base64') : png
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

/**
 * How two images differ: `changed` is the share of pixels where any channel
 * moved by more than `threshold` (0-255), `mean` the average channel difference.
 */
/** Averages `block` x `block` squares, so grain doesn't count as change. */
function blockMeans(p, block) {
  const w = Math.floor(p.width / block), h = Math.floor(p.height / block)
  const data = new Float64Array(w * h * 4)
  for (let y = 0; y < h * block; y++) {
    for (let x = 0; x < w * block; x++) {
      const i = (y * p.width + x) * 4, o = (Math.floor(y / block) * w + Math.floor(x / block)) * 4
      for (let c = 0; c < 4; c++) data[o + c] += p.data[i + c] / (block * block)
    }
  }
  return { width: w, height: h, data }
}

export async function difference(a, b, threshold = 10, block = 1) {
  let [pa, pb] = await Promise.all([pixels(a), pixels(b)])
  if (block > 1 && pa.width === pb.width && pa.height === pb.height) [pa, pb] = [blockMeans(pa, block), blockMeans(pb, block)]
  if (pa.width !== pb.width || pa.height !== pb.height) {
    return { sameSize: false, changed: 1, mean: 255, size: `${pa.width}x${pa.height} vs ${pb.width}x${pb.height}` }
  }
  let changed = 0
  let total = 0
  const n = pa.width * pa.height
  for (let i = 0; i < n; i++) {
    let worst = 0
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(pa.data[i * 4 + c] - pb.data[i * 4 + c])
      total += d
      if (d > worst) worst = d
    }
    if (worst > threshold) changed++
  }
  return { sameSize: true, changed: changed / n, mean: total / (n * 4) }
}

/** Limits under which two renders count as the same picture. */
export const SAME = { changed: 0.005, mean: 0.8 }

export function isSame(diff, limits = SAME) {
  return diff.sameSize && diff.changed <= limits.changed && diff.mean <= limits.mean
}

/**
 * Compares a PNG with tests/golden/<name>.png. With `update`, or when the
 * golden is missing, writes it instead. Always keeps the actual image in
 * .test/actual for a look.
 */
export async function matchGolden(name, pngBase64, { update = false, limits = SAME } = {}) {
  const buf = Buffer.from(pngBase64, 'base64')
  mkdirSync(actualDir, { recursive: true })
  writeFileSync(join(actualDir, `${name}.png`), buf)
  const golden = join(goldenDir, `${name}.png`)
  if (update || !existsSync(golden)) {
    mkdirSync(dirname(golden), { recursive: true })
    writeFileSync(golden, buf)
    return { written: true }
  }
  const diff = await difference(readFileSync(golden), buf, 10, limits.block ?? 1)
  return { written: false, diff, pass: isSame(diff, limits) }
}
