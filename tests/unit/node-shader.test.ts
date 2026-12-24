import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ShaderLib } from 'three'
import { compileLive, farPictures, liveFragment, liveProblem, scratchGrid, stackGraph, VORONOI_EVEN } from '../../src/renderer/src/three/node-shader'
import { GraphEval, NODE_DEFS, type NodeGraph } from '../../src/renderer/src/three/nodes'
import { MATERIAL_LIBRARY } from '../../src/renderer/src/three/materials'
import { fieldsFor, runGraph, takeCoarse } from '../../src/renderer/src/three/node-worker'
import { heightToNormals, surfaceNoise, textureValues } from '../../src/renderer/src/three/procedural'
import type { TextureKind } from '../../src/renderer/src/three/types'

const place = { extent: 200, lo: [-100, -100, -100] as [number, number, number], hi: [100, 100, 100] as [number, number, number] }
const graph = (nodes: { id: string; type: string; params?: Record<string, unknown> }[], links: NodeGraph['links']): NodeGraph =>
  ({ nodes: nodes.map((n) => ({ x: 0, y: 0, ...n })), links }) as NodeGraph

/** Every name the code calls is made in the code before its use. */
function checkOrder(glsl: string): void {
  const made = new Set<string>()
  for (const line of glsl.split('\n')) {
    for (const m of line.matchAll(/\b(sx[A-Za-z0-9_]+)\s*\(/g)) {
      if (new RegExp(`^(float|vec[234]|uint|void)\\s+${m[1]}\\(`).test(line)) made.add(m[1])
      else assert.ok(made.has(m[1]), `${m[1]} is used before it is made: ${line}`)
    }
  }
}

test('live shaders: settings are numbers, not code, so a slider never compiles anything', () => {
  const make = (scale: number, color: string, fac: number, mode = 'mix'): NodeGraph => graph([
    { id: 'n', type: 'noise', params: { scale, detail: scale, seed: scale } },
    { id: 'r', type: 'ramp', params: { stops: [{ at: 0, color }, { at: fac, color: '#ffffff' }] } },
    { id: 'm', type: 'mix', params: { fac, mode } },
    { id: 'o', type: 'output', params: { strength: fac } }
  ], [{ from: 'n', to: 'r', input: 'fac' }, { from: 'r', to: 'm', input: 'a' }, { from: 'm', to: 'o', input: 'color' }, { from: 'n', to: 'o', input: 'bump' }])
  const a = compileLive(make(3, '#102030', 0.4)), b = compileLive(make(7, '#a0b0c0', 0.9))
  assert.equal(a.key, b.key)
  assert.equal(a.glsl, b.glsl)
  assert.notDeepEqual([...a.numbers], [...b.numbers])
  assert.notDeepEqual([...a.ints], [...b.ints])
  assert.notEqual(compileLive(make(3, '#102030', 0.4, 'multiply')).key, a.key, 'a different blend is different code')
})

test('live shaders: every node type compiles, with everything made before it is used', () => {
  for (const d of NODE_DEFS) {
    if (!d.output || d.type === 'group' || d.type === 'group_input') continue
    const nodes = [{ id: 'src', type: 'noise' }, { id: 'x', type: d.type, params: d.type === 'image' ? { picture: 'pabcd' } : {} }, { id: 'o', type: 'output' }]
    const links = [...d.inputs.map((i) => ({ from: 'src', to: 'x', input: i.name })), { from: 'x', to: 'o', input: 'color' }, { from: 'x', to: 'o', input: 'bump' }]
    for (const at of [null, place]) {
      const s = compileLive(graph(nodes, links), { place: at })
      assert.ok(!/undefined|NaN/.test(s.glsl), d.type)
      assert.equal(liveProblem(s), null, d.type)
      checkOrder(s.glsl)
    }
  }
})

test('live shaders: the library compiles; blurs, places and shapes become pictures the shader reads', () => {
  const kinds: Record<string, string[]> = {}
  for (const m of MATERIAL_LIBRARY) {
    const g = m.material?.nodes ?? (m.material?.textures ? stackGraph(m.material.textures, { color: '#888888', roughness: 0.5, metalness: 0, painted: false, dark: '#444444', light: '#aaaaaa' }) : null)
    if (!g) continue
    const s = compileLive(g, { place })
    checkOrder(s.glsl)
    assert.equal(liveProblem(s), null, m.id)
    kinds[m.id] = s.inputs.map((i) => i.kind)
  }
  assert.deepEqual(kinds.leather, ['blur'])
  assert.deepEqual(kinds['worn-paint']?.sort(), ['place', 'shape'])
  assert.deepEqual(kinds['veined-marble'], [])
})

test('live shaders: a graph that doubles at every step is refused, and quickly', () => {
  const nodes: { id: string; type: string }[] = [{ id: 'w0', type: 'noise' }]
  const links: NodeGraph['links'] = []
  for (let i = 1; i <= 12; i++) {
    nodes.push({ id: `w${i}`, type: 'warp' })
    links.push({ from: `w${i - 1}`, to: `w${i}`, input: 'value' }, { from: `w${i - 1}`, to: `w${i}`, input: 'by' })
  }
  nodes.push({ id: 'o', type: 'output' })
  links.push({ from: 'w12', to: 'o', input: 'bump' })
  const t = Date.now()
  assert.match(liveProblem(compileLive(graph(nodes, links))) ?? '', /too much/)
  assert.ok(Date.now() - t < 200)
})

test('a texture stack as a graph computes what the stack bakes', () => {
  const S = 64
  const g = stackGraph([
    { kind: 'noise', channel: 'bump', scale: 5, strength: 0.7 },
    { kind: 'checker', channel: 'bump', scale: 2, strength: 0.8 },
    { kind: 'wave', channel: 'roughness', scale: 3, low: 0.1, high: 0.9, strength: 0.5 }
  ], { color: '#808080', roughness: 0.6, metalness: 0, painted: false, dark: '#000000', light: '#ffffff' })
  const b = new GraphEval(g, S).bake()
  const v = (kind: TextureKind, scale: number): Float32Array => textureValues({ kind, channel: 'bump', scale }, S)
  const n = v('noise', 5), c = v('checker', 2), w = v('wave', 3)
  const h = new Float32Array(S * S).map((_, i) => 0.5 + (n[i] - 0.5) * 0.7 + (c[i] - 0.5) * 0.8)
  const want = heightToNormals(h, S, 1), got = heightToNormals(b.bump!, S, 1)
  for (let i = 0; i < want.length; i++) assert.ok(Math.abs(want[i] - got[i]) <= 1)
  for (let i = 0; i < S * S; i++) assert.ok(Math.abs(b.roughness![i] - (0.6 + (0.1 + 0.8 * w[i] - 0.6) * 0.5)) < 1e-5)
})

test('scratches: every scratch near a pixel is in its grid cell', () => {
  const t = { kind: 'scratches' as TextureKind, channel: 'color' as const, scale: 8, angle: 20, seed: 3 }
  const g = scratchGrid(t), S = 512, v = textureValues(t, S)
  let missing = 0, marked = 0
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    if (v[y * S + x] <= 0) continue
    marked++
    const c = Math.floor((y / S) * 64) * 64 + Math.floor((x / S) * 64)
    const from = g.data[c * 4], n = g.data[c * 4 + 1]
    let near = 9
    for (let i = 0; i < n; i++) {
      const [mx, my, a, l] = g.data.subarray((from + i) * 4, (from + i) * 4 + 4)
      const len = Math.floor(l) / 8192
      let dx = (x + 0.5) / S - mx, dy = (y + 0.5) / S - my
      dx -= Math.round(dx)
      dy -= Math.round(dy)
      const k = Math.max(-len / 2, Math.min(len / 2, dx * Math.cos(a) + dy * Math.sin(a)))
      near = Math.min(near, Math.hypot(dx - Math.cos(a) * k, dy - Math.sin(a) * k))
    }
    // Up to a pixel past the end, and half a pixel of rounding each way.
    if (near > 2 / S) missing++
  }
  assert.ok(marked > 1000)
  assert.equal(missing, 0)
})

test('patterns finer than a pixel fade to what they average', () => {
  const mean = (kind: TextureKind, scale: number, detail: number | undefined, S: number): number => {
    const v = textureValues({ kind, channel: 'color', scale, detail }, S)
    return v.reduce((a, b) => a + b, 0) / v.length
  }
  const cells = mean('voronoi', 40, 0, 512), cracks = mean('voronoi', 40, 1, 512)
  assert.ok(Math.abs(cells - VORONOI_EVEN.cells) < 0.02, `cells ${cells}`)
  assert.ok(Math.abs(cracks - VORONOI_EVEN.cracks) < 0.02, `cracks ${cracks}`)
  const got = scratchGrid({ kind: 'scratches', channel: 'color', scale: 8 }).even, real = mean('scratches', 8, undefined, 1024)
  assert.ok(Math.abs(got - real) < 0.02, `scratches ${got} vs ${real}`)
})

test('the new outputs: height, clear coat, glow and opacity bake, and old graphs give only what they did', () => {
  const g = graph([
    { id: 'c', type: 'checker', params: { scale: 2 } }, { id: 'e', type: 'color', params: { color: '#ff8000' } }, { id: 'o', type: 'output' }
  ], [
    { from: 'c', to: 'o', input: 'height' }, { from: 'c', to: 'o', input: 'clearcoat' }, { from: 'e', to: 'o', input: 'emission' }, { from: 'c', to: 'o', input: 'opacity' }
  ])
  const b = new GraphEval(g, 16).bake()
  assert.deepEqual(Object.keys(b).sort(), ['clearcoat', 'emission', 'height', 'opacity'])
  assert.deepEqual([...b.height!], [...textureValues({ kind: 'checker', channel: 'color', scale: 2 }, 16)])
  assert.ok(Math.abs(b.emission![1] - 128 / 255) < 1e-6)
  assert.deepEqual(compileLive(g).outputs, { color: false, roughness: false, metalness: false, relief: true, height: true, clearcoat: true, emission: true, opacity: true })
  const old = graph([{ id: 'c', type: 'checker' }, { id: 'o', type: 'output' }], [{ from: 'c', to: 'o', input: 'color' }])
  assert.deepEqual(Object.keys(new GraphEval(old, 16).bake()), ['color'])
})

test("live shaders fit into three.js's own material shader, and say so when they don't", () => {
  const text = ShaderLib.physical.fragmentShader
  const all = compileLive(graph([{ id: 'c', type: 'checker' }, { id: 'e', type: 'color' }, { id: 'o', type: 'output' }],
    [...['roughness', 'metalness', 'bump', 'clearcoat', 'opacity'].map((input) => ({ from: 'c', to: 'o', input })), { from: 'e', to: 'o', input: 'color' }, { from: 'e', to: 'o', input: 'emission' }]))
  const out = liveFragment(text, all, false)!
  assert.ok(out)
  for (const used of ['sxColor', 'sxOpacity', 'sxRough', 'sxMetal', 'sxCoat', 'sxEmission', 'sxNormal']) {
    assert.ok(out.lastIndexOf(used) > out.indexOf('sxEval( vUv );'), `${used} is read after it is worked out`)
  }
  assert.ok(!out.includes('#include <alphamap_fragment>'))
  assert.equal(liveFragment(text.replace('#include <map_fragment>', ''), all, false), null)
})

test('a graph baked away from the window gives the same pictures, shape and pictures included', () => {
  const S = 32, n = S * S
  const position = new Float32Array(n * 3).map((_, i) => Math.sin(i) * 100)
  const place = { position, extent: 200, lo: [-100, -100, -100] as [number, number, number], hi: [100, 100, 100] as [number, number, number] }
  const edges = new Float32Array(n).map((_, i) => (i % 7) / 7)
  const pic = new Float32Array(n * 3).map((_, i) => (i % 5) / 5)
  const ctx = {
    picture: (id: string) => (id === 'p' ? pic : null),
    mesh: {
      edges: () => edges, cavities: () => edges, occlusion: () => edges, place: () => place,
      noise: (scale: number, seed: number) => surfaceNoise(position, 200, scale, seed),
      position: (axis: 'x' | 'y' | 'z') => new Float32Array(n).map((_, i) => Math.max(0, Math.min(1, (position[i * 3 + 'xyz'.indexOf(axis)] + 100) / 200)))
    }
  }
  const g = graph([
    { id: 'e', type: 'edges' }, { id: 's', type: 'surface_noise' }, { id: 'y', type: 'position' }, { id: 'i', type: 'image', params: { picture: 'p' } }, { id: 'o', type: 'output' }
  ], [{ from: 'i', to: 'o', input: 'color' }, { from: 'e', to: 'o', input: 'roughness' }, { from: 's', to: 'o', input: 'bump' }, { from: 'y', to: 'o', input: 'opacity' }])
  const job = { graph: g, size: S, roughness: 0.5, metalness: 0 }
  const here = runGraph(job, ctx), away = runGraph({ ...job, fields: structuredClone(fieldsFor(g, S, ctx)) })
  assert.deepEqual(Object.keys(here).sort(), ['color', 'normal', 'opacity', 'rm'])
  assert.deepEqual(away, here)
})

test('relief a raised shape already has comes off the heights, the right way up', () => {
  const S = 8, W = 4
  // Coarse heights rise with v, which starts at the bottom; pictures start at the top.
  const data = new Float32Array(W * W).map((_, i) => (Math.floor(i / W) + 0.5) / W)
  const h = new Float32Array(S * S).map((_, i) => 1 - (Math.floor(i / S) + 0.5) / S)
  takeCoarse(h, S, { data, width: W, amount: 1 })
  for (let y = 1; y < S - 1; y++) assert.ok(Math.abs(h[y * S + 3]) < 1e-6, `row ${y}: ${h[y * S + 3]}`)
})

test('seen from afar a pattern is read from its picture, unless the shader reads too many already', () => {
  const g = graph([{ id: 'c', type: 'checker' }, { id: 'o', type: 'output' }], [{ from: 'c', to: 'o', input: 'color' }, { from: 'c', to: 'o', input: 'bump' }, { from: 'c', to: 'o', input: 'metalness' }])
  const s = compileLive(g)
  assert.deepEqual(farPictures(s), { color: 'uSxFarColor', rm: 'uSxFarRm', normal: 'uSxFarNormal' })
  const out = liveFragment(ShaderLib.physical.fragmentShader, s, false)!
  assert.ok(out.includes('uniform sampler2D uSxFarNormal;'))
  assert.ok(!out.includes('sxRough = mix'), 'what the graph leaves alone is left alone')
  const full = { ...s, inputs: Array.from({ length: 4 }, (_, i) => ({ kind: 'picture' as const, id: `p${i}`, name: `uSxT${i}` })) } as unknown as typeof s
  assert.equal(farPictures(full), null)
  assert.ok(!liveFragment(ShaderLib.physical.fragmentShader, full, false)!.includes('uSxFar'))
})
