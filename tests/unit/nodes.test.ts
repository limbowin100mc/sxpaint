import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanGraph, flattenGraph, GraphEval, graphFromStack, graphNeedsObject, groupMap, NODE_DEFS, nodeInputs, outputKind } from '../../src/renderer/src/three/nodes'
import { textureValues } from '../../src/renderer/src/three/procedural'
import { copyNodes, frameNodes, groupNodes, levelOf, pasteNodes, removeNodes, ungroupNode } from '../../src/renderer/src/three/node-edit'

/** A stand-in for an object's shape: edges along the border of the square, open in the middle. */
function fakeMesh(S: number) {
  const ring = (f: (d: number) => number) => {
    const out = new Float32Array(S * S)
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) out[y * S + x] = f(Math.min(x, y, S - 1 - x, S - 1 - y) / S)
    return out
  }
  return {
    edges: () => ring((d) => (d < 0.08 ? 1 : 0)),
    cavities: () => new Float32Array(S * S),
    occlusion: () => ring((d) => Math.min(1, 0.5 + d * 4)),
    noise: (scale: number, seed: number) => textureValues({ kind: 'noise', channel: 'color', scale: Math.max(1, Math.round(scale)), seed }, S),
    // x across the square, y up it, z a constant: like a slab seen from the front.
    position: (axis: 'x' | 'y' | 'z') => {
      const out = new Float32Array(S * S)
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) out[y * S + x] = axis === 'x' ? x / (S - 1) : axis === 'y' ? 1 - y / (S - 1) : 1
      return out
    }
  }
}

const color = (c: string): string => {
  if (!/^#[0-9a-f]{6}$/i.test(c)) throw new Error(`bad colour ${c}`)
  return c.toLowerCase()
}

const marble = {
  nodes: [
    { id: 'n', type: 'noise', params: { scale: 3, detail: 5, seed: 4 } },
    { id: 'w', type: 'wave', params: { scale: 2, angle: 30 } },
    { id: 'warp', type: 'warp', params: { amount: 0.08 } },
    { id: 'ramp', type: 'ramp', params: { stops: ['#f4f1ea', { at: 0.8, color: '#e6e1d6' }, '#6f6a62'] } },
    { id: 'r', type: 'map_range', params: { to_min: 0.15, to_max: 0.35 } },
    { id: 'out', type: 'output' }
  ],
  links: [
    { from: 'w', to: 'warp', input: 'value' },
    { from: 'n', to: 'warp', input: 'by' },
    { from: 'warp', to: 'ramp' },
    { from: 'ramp', to: 'out', input: 'color' },
    { from: 'warp', to: 'r' },
    { from: 'r', to: 'out', input: 'roughness' }
  ]
}

test('a graph is checked: types, settings, sockets, one output, no loops', () => {
  const g = cleanGraph(marble, color)
  assert.equal(g.nodes.length, 6)
  assert.deepEqual(g.links.find((l) => l.to === 'ramp'), { from: 'warp', to: 'ramp', input: 'fac' }, 'a single-input node takes the link without naming it')
  const stops = g.nodes.find((n) => n.id === 'ramp')!.params!.stops as { at: number }[]
  assert.deepEqual(stops.map((s) => s.at), [0, 0.8, 1])
  assert.equal((g.nodes[0].params as { scale: number }).scale, 3)
  assert.throws(() => cleanGraph({ nodes: [{ type: 'plasma' }, { type: 'output' }], links: [] }, color), /type must be one of/)
  assert.throws(() => cleanGraph({ nodes: [{ type: 'noise' }], links: [] }, color), /exactly one output/)
  assert.throws(() => cleanGraph({ nodes: [{ type: 'noise', params: { size: 2 } }, { type: 'output' }], links: [] }, color), /no setting "size"/)
  assert.throws(() => cleanGraph({ ...marble, links: [...marble.links, { from: 'n', to: 'out', input: 'shine' }] }, color), /inputs: color, roughness, metalness, bump/)
  assert.throws(() => cleanGraph({ ...marble, links: [...marble.links, { from: 'n', to: 'out', input: 'color' }] }, color), /two links/)
  const loop = {
    nodes: [{ id: 'a', type: 'invert' }, { id: 'b', type: 'invert' }, { id: 'o', type: 'output' }],
    links: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }, { from: 'b', to: 'o', input: 'bump' }]
  }
  assert.throws(() => cleanGraph(loop, color), /loop: (a → b → a|b → a → b)/)
  // Clamped, not refused: a scale past the range.
  const big = cleanGraph({ nodes: [{ id: 'n', type: 'noise', params: { scale: 9999 } }, { type: 'output' }], links: [] }, color)
  assert.equal((big.nodes[0].params as { scale: number }).scale, 256)
})

test('a graph bakes to colour, roughness and relief, the same every time, and tiles', () => {
  const g = cleanGraph(marble, color)
  const a = new GraphEval(g, 64).bake()
  const b = new GraphEval(g, 64).bake()
  assert.ok(a.color && a.roughness, 'colour and roughness are driven')
  assert.equal(a.metalness, undefined, 'metalness is left to the material')
  assert.equal(a.bump, undefined)
  assert.deepEqual(a.color, b.color)
  assert.equal(a.color!.length, 64 * 64 * 3)
  for (const v of a.roughness!) assert.ok(v >= 0.15 - 1e-6 && v <= 0.35 + 1e-6, `roughness ${v} out of the mapped range`)
  // Marble is mostly light with some dark veins.
  let dark = 0
  for (let i = 0; i < 64 * 64; i++) if (a.color![i * 3] < 0.6) dark++
  assert.ok(dark > 0 && dark < 64 * 64 * 0.5, `dark share ${dark / 4096}`)
  // The left and right edges meet: neighbours across the seam differ no more than inside.
  const r = a.roughness!
  let seam = 0, inside = 0
  for (let y = 0; y < 64; y++) {
    seam += Math.abs(r[y * 64] - r[y * 64 + 63])
    inside += Math.abs(r[y * 64 + 31] - r[y * 64 + 32])
  }
  assert.ok(seam < inside * 3 + 0.5, `seam ${seam.toFixed(3)} vs inside ${inside.toFixed(3)}`)
})

test('maths, mixes and conversions between values and colours', () => {
  const g = cleanGraph({
    nodes: [
      { id: 'v', type: 'value', params: { value: 0.25 } },
      { id: 'm', type: 'math', params: { op: 'add', b: 0.5 } },
      { id: 'c', type: 'color', params: { color: '#ff0000' } },
      { id: 'mix', type: 'mix', params: { mode: 'multiply', fac: 1, b: '#808080' } },
      { id: 'o', type: 'output', params: { strength: 1 } }
    ],
    links: [
      { from: 'v', to: 'm', input: 'a' },
      { from: 'm', to: 'o', input: 'roughness' },
      { from: 'c', to: 'mix', input: 'a' },
      { from: 'mix', to: 'o', input: 'color' },
      // A colour into a value socket: its brightness.
      { from: 'c', to: 'o', input: 'bump' }
    ]
  }, color)
  const b = new GraphEval(g, 8).bake()
  assert.ok(Math.abs(b.roughness![0] - 0.75) < 1e-6)
  assert.ok(Math.abs(b.color![0] - 128 / 255) < 1e-3 && b.color![1] === 0 && b.color![2] === 0, `multiply: ${Array.from(b.color!.slice(0, 3))}`)
  assert.ok(Math.abs(b.bump![0] - 0.2126) < 1e-4, `red's brightness ${b.bump![0]}`)
})

test('a texture stack becomes the graph that bakes the same pattern', () => {
  const layers = [
    { kind: 'voronoi' as const, channel: 'color' as const, scale: 3, detail: 1, colors: [{ at: 0, color: '#202020' }, { at: 1, color: '#e0e0e0' }] },
    { kind: 'noise' as const, channel: 'roughness' as const, scale: 6, low: 0.2, high: 0.6 },
    { kind: 'scratches' as const, channel: 'bump' as const, scale: 2, strength: 0.4 }
  ]
  const g = cleanGraph(graphFromStack(layers, '#888888', 0.5, 0), color)
  const b = new GraphEval(g, 32).bake()
  assert.ok(b.color && b.roughness && b.bump && !b.metalness)
  const v = textureValues({ kind: 'noise', channel: 'roughness', scale: 6 }, 32)
  for (let i = 0; i < 32 * 32; i += 97) assert.ok(Math.abs(b.roughness![i] - (0.2 + 0.4 * v[i])) < 1e-5)
  assert.ok(NODE_DEFS.every((d) => d.note.length > 0), 'every node explains itself')
})

test('the node library materials are valid graphs that drive colour', async () => {
  const { MATERIAL_LIBRARY } = await import('../../src/renderer/src/three/materials')
  const withNodes = MATERIAL_LIBRARY.filter((m) => m.material?.nodes)
  assert.deepEqual(withNodes.map((m) => m.id), ['veined-marble', 'terrazzo', 'worn-paint', 'leather'])
  for (const m of withNodes) {
    const g = cleanGraph(m.material!.nodes, color)
    const b = new GraphEval(g, 32, undefined, { mesh: fakeMesh(32) }).bake()
    assert.ok(b.color, `${m.id} drives colour`)
    let lo = 1, hi = 0
    for (let i = 0; i < b.color!.length; i += 3) {
      const v = 0.2126 * b.color![i] + 0.7152 * b.color![i + 1] + 0.0722 * b.color![i + 2]
      lo = Math.min(lo, v)
      hi = Math.max(hi, v)
    }
    assert.ok(hi - lo > 0.05, `${m.id} has a visible pattern (${lo.toFixed(2)}..${hi.toFixed(2)})`)
  }
})

test('shape and image nodes read the object and its pictures; without them they fall back quietly', () => {
  const g = cleanGraph({
    nodes: [
      { id: 'e', type: 'edges', params: { amount: 1 } },
      { id: 'pic', type: 'image', params: { picture: 'pabc123', repeat: 2 } },
      { id: 'o', type: 'output' }
    ],
    links: [{ from: 'e', to: 'o', input: 'metalness' }, { from: 'pic', to: 'o', input: 'color' }]
  }, color)
  const S = 16
  const pic = new Float32Array(S * S * 3)
  for (let i = 0; i < S * S; i++) pic[i * 3] = (i % S) / (S - 1)
  const b = new GraphEval(g, S, undefined, { mesh: fakeMesh(S), picture: (id) => (id === 'pabc123' ? pic : null) }).bake()
  assert.equal(b.metalness![0], 1, 'the border is an edge')
  assert.equal(b.metalness![8 * S + 8], 0, 'the middle is not')
  // Repeat 2: the picture's left-to-right ramp runs twice across.
  assert.ok(b.color![0] < 0.01 && b.color![(S / 2) * 3] < 0.01, 'the ramp starts again halfway')
  const bare = new GraphEval(g, S).bake()
  assert.ok(bare.metalness!.every((v) => v === 0), 'no object: no edges')
  assert.ok(bare.color!.every((v) => v === 0.5), 'no picture: grey')
  assert.throws(() => cleanGraph({ nodes: [{ type: 'image', params: { picture: 'C:/x.png' } }, { type: 'output' }] }, color), /give file/)
  // Pictures over 1024 px get ids that start with q (pictures.ts).
  for (const picture of ['pabc123', 'q1x2y3zx1kx']) assert.ok(cleanGraph({ nodes: [{ type: 'image', params: { picture } }, { type: 'output' }] }, color))
})

test('Voronoi gives one random value per cell, seeded and tiling, beside cells and cracks', async () => {
  const S = 64, scale = 4
  const g = (mode: string, seed = 3) => cleanGraph({ nodes: [{ id: 'v', type: 'voronoi', params: { scale, mode, seed } }, { id: 'o', type: 'output' }], links: [{ from: 'v', to: 'o', input: 'roughness' }] }, color)
  const r = new GraphEval(g('random'), S).bake().roughness!
  const cells = new GraphEval(g('cells'), S).bake().roughness!
  const distinct = new Set(Array.from(r, (v) => v.toFixed(6)))
  assert.ok(distinct.size <= scale * scale && distinct.size >= scale * scale - 2, `one value per cell: ${distinct.size} values for ${scale * scale} cells`)
  let lo = 1, hi = 0
  for (const v of r) {
    lo = Math.min(lo, v)
    hi = Math.max(hi, v)
  }
  assert.ok(lo >= 0 && hi <= 1 && hi - lo > 0.5, `values spread over 0..1: ${lo.toFixed(2)}..${hi.toFixed(2)}`)
  // Each cell's value is the same everywhere in it: where the cell pattern is smallest (a cell's point), the
  // random value matches its neighbours'.
  let same = 0, total = 0
  for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) {
    const i = y * S + x
    if (cells[i] > 0.2) continue
    total++
    if (r[i] === r[i + 1] && r[i] === r[i - S]) same++
  }
  assert.ok(total > 0 && same / total > 0.9, `flat inside cells: ${same}/${total}`)
  // The wrap: the left and right columns are in the same cells most of the way down.
  let wrap = 0
  for (let y = 0; y < S; y++) if (r[y * S] === r[y * S + S - 1]) wrap++
  assert.ok(wrap > S * 0.7, `tiles across the seam: ${wrap}/${S}`)
  assert.deepEqual(new GraphEval(g('random'), S).bake().roughness, r, 'the same every time')
  assert.notDeepEqual(new GraphEval(g('random', 4), S).bake().roughness, r, 'another seed, other values')
  // The texture stack's Voronoi never reaches the random mode.
  assert.deepEqual(textureValues({ kind: 'voronoi', channel: 'color', scale, detail: 0, seed: 3 }, S), cells)
  const { cleanMaterial } = await import('../../src/renderer/src/three/materials')
  assert.equal(cleanMaterial({ textures: [{ kind: 'voronoi', detail: -1 }] }, color)!.textures![0].detail, 0, 'a stack layer clamps to cells')
})

test('position gives 0..1 across the object along an axis, and a gradient off it', () => {
  const g = (axis: string) => cleanGraph({ nodes: [{ id: 'p', type: 'position', params: { axis } }, { id: 'o', type: 'output' }], links: [{ from: 'p', to: 'o', input: 'roughness' }] }, color)
  const S = 16
  assert.ok(graphNeedsObject(g('y')), 'position needs the object')
  const y = new GraphEval(g('y'), S, undefined, { mesh: fakeMesh(S) }).bake().roughness!
  assert.equal(y[(S - 1) * S], 0, 'the bottom row is 0')
  assert.equal(y[0], 1, 'the top row is 1')
  const x = new GraphEval(g('x'), S, undefined, { mesh: fakeMesh(S) }).bake().roughness!
  assert.equal(x[S - 1], 1)
  // Off the object: x across, y up, z flat.
  const off = new GraphEval(g('y'), S).bake().roughness!
  assert.ok(off[0] > 0.9 && off[(S - 1) * S] < 0.1, 'y runs up the square')
  assert.ok(new GraphEval(g('z'), S).bake().roughness!.every((v) => v === 0.5))
  assert.throws(() => cleanGraph({ nodes: [{ type: 'position', params: { axis: 'w' } }, { type: 'output' }] }, color), /axis must be one of: x, y, z/)
})

test('a reroute passes a value or a colour straight on; frames are checked and bake nothing', () => {
  const raw = {
    nodes: [
      { id: 'c', type: 'color', params: { color: '#336699' } },
      { id: 'dot', type: 'reroute' },
      { id: 'v', type: 'value', params: { value: 0.3 } },
      { id: 'dot2', type: 'reroute' },
      { id: 'o', type: 'output' }
    ],
    links: [{ from: 'c', to: 'dot' }, { from: 'dot', to: 'o', input: 'color' }, { from: 'v', to: 'dot2' }, { from: 'dot2', to: 'o', input: 'roughness' }],
    frames: [{ id: 'f', label: 'Base', nodes: ['c', 'dot'] }]
  }
  const g = cleanGraph(raw, color)
  assert.deepEqual(g.frames, [{ id: 'f', label: 'Base', nodes: ['c', 'dot'] }])
  const b = new GraphEval(g, 4).bake()
  assert.ok(Math.abs(b.color![0] - 0x33 / 255) < 1e-6 && Math.abs(b.color![2] - 0x99 / 255) < 1e-6, 'the colour comes through')
  assert.ok(Math.abs(b.roughness![0] - 0.3) < 1e-6, 'the value comes through')
  assert.equal(outputKind(g, 'dot', groupMap(g)), 'color', 'a reroute gives what it is fed')
  assert.equal(outputKind(g, 'dot2', groupMap(g)), 'value')
  const noFrames = new GraphEval({ ...g, frames: undefined }, 4).bake()
  assert.deepEqual(noFrames, b, 'frames change nothing baked')
  assert.throws(() => cleanGraph({ ...raw, frames: [{ label: 'x', nodes: ['nope'] }] }, color), /"nope", which is not a node/)
  assert.throws(() => cleanGraph({ ...raw, frames: [{ nodes: ['c'] }, { nodes: ['c'] }] }, color), /in two frames/)
  assert.throws(() => cleanGraph({ ...raw, frames: [{ nodes: ['c'], colour: 'red' }] }, color), /no field "colour"/)
})

/** A group that makes a two-colour ramp of whatever value it is given, with a default when nothing is. */
const tintGroup = {
  id: 'tint', name: 'Tint',
  nodes: [
    { id: 'in', type: 'group_input', params: { name: 'amount', value: 0.25 } },
    { id: 'r', type: 'ramp', params: { stops: ['#000000', '#ff0000'] } },
    { id: 'out', type: 'group_output' }
  ],
  links: [{ from: 'in', to: 'r' }, { from: 'r', to: 'out' }]
}

test('node groups evaluate like the nodes they hold, inputs and defaults included', () => {
  const grouped = cleanGraph({
    nodes: [
      { id: 'v', type: 'value', params: { value: 0.5 } },
      { id: 'g1', type: 'group', params: { group: 'tint' } },
      { id: 'g2', type: 'group', params: { group: 'tint' } },
      { id: 'o', type: 'output' }
    ],
    links: [{ from: 'v', to: 'g1', input: 'amount' }, { from: 'g1', to: 'o', input: 'color' }, { from: 'g2', to: 'o', input: 'roughness' }],
    groups: [tintGroup]
  }, color)
  assert.deepEqual(nodeInputs(grouped.nodes[1], groupMap(grouped)), [{ name: 'amount', label: 'amount', kind: 'value' }])
  assert.equal(outputKind(grouped, 'g1', groupMap(grouped)), 'color', 'a group gives what its output is fed')
  const b = new GraphEval(grouped, 4).bake()
  assert.ok(Math.abs(b.color![0] - 0.5) < 1e-6 && b.color![1] === 0, `fed 0.5: half red (${b.color![0]})`)
  // g2 has nothing plugged in: its input's own 0.25 runs the ramp, and red's brightness is the roughness.
  assert.ok(Math.abs(b.roughness![0] - 0.25 * 0.2126) < 1e-5, `unplugged: the default (${b.roughness![0]})`)
  // Opened out: copies named group/inner, the group node kept as a reroute.
  const flat = flattenGraph(grouped)
  assert.ok(flat.nodes.some((n) => n.id === 'g1/r') && flat.nodes.find((n) => n.id === 'g1')!.type === 'reroute')
  // A group in a group.
  const nested = cleanGraph({
    nodes: [{ id: 'outer', type: 'group', params: { group: 'wrap' } }, { id: 'o', type: 'output' }],
    links: [{ from: 'outer', to: 'o', input: 'color' }],
    groups: [
      tintGroup,
      { id: 'wrap', name: 'Wrap', nodes: [{ id: 'k', type: 'value', params: { value: 1 } }, { id: 'inner', type: 'group', params: { group: 'tint' } }, { id: 'out', type: 'group_output' }], links: [{ from: 'k', to: 'inner', input: 'amount' }, { from: 'inner', to: 'out' }] }
    ]
  }, color)
  const nb = new GraphEval(nested, 4).bake()
  assert.ok(Math.abs(nb.color![0] - 1) < 1e-6, 'the inner group runs with the outer group\'s value')
})

test('node groups are checked: real groups, one output, inputs by name, never themselves, no loops through them', () => {
  const base = (extra: object) => ({ nodes: [{ id: 'g', type: 'group', params: { group: 'tint' } }, { id: 'o', type: 'output' }], links: [{ from: 'g', to: 'o', input: 'color' }], groups: [tintGroup], ...extra })
  assert.doesNotThrow(() => cleanGraph(base({}), color))
  assert.throws(() => cleanGraph(base({ groups: [] }), color), /names no group "tint"/)
  assert.throws(() => cleanGraph(base({ groups: [{ ...tintGroup, nodes: tintGroup.nodes.filter((n) => n.type !== 'group_output'), links: [{ from: 'in', to: 'r' }] }] }), color), /exactly one group_output/)
  assert.throws(() => cleanGraph(base({ links: [{ from: 'g', to: 'o', input: 'color' }, { from: 'o', to: 'g', input: 'amount' }] }), color), /nothing to give/)
  assert.throws(() => cleanGraph(base({ links: [{ from: 'g', to: 'g', input: 'size' }] }), color), /group node "g"'s inputs: amount/)
  assert.throws(() => cleanGraph({ nodes: [{ type: 'group_input' }, { type: 'output' }] }, color), /go inside a group/)
  assert.throws(() => cleanGraph(base({ groups: [{ ...tintGroup, nodes: [...tintGroup.nodes, { id: 'mo', type: 'output' }] }] }), color), /can’t hold the material output/)
  // A group holding itself, through another group.
  const selfish = base({
    groups: [
      { ...tintGroup, nodes: [...tintGroup.nodes, { id: 'deep', type: 'group', params: { group: 'b' } }] },
      { id: 'b', name: 'B', nodes: [{ id: 'x', type: 'group', params: { group: 'tint' } }, { id: 'out', type: 'group_output' }], links: [{ from: 'x', to: 'out' }] }
    ]
  })
  assert.throws(() => cleanGraph(selfish, color), /holds itself: (Tint → B → Tint|B → Tint → B)/)
  // A loop through a group: its output fed back into its input.
  const loop = {
    nodes: [{ id: 'g', type: 'group', params: { group: 'pass' } }, { id: 'inv', type: 'invert' }, { id: 'o', type: 'output' }],
    links: [{ from: 'g', to: 'inv' }, { from: 'inv', to: 'g', input: 'x' }, { from: 'inv', to: 'o', input: 'bump' }],
    groups: [{ id: 'pass', name: 'Pass', nodes: [{ id: 'i', type: 'group_input', params: { name: 'x' } }, { id: 'out', type: 'group_output' }], links: [{ from: 'i', to: 'out' }] }]
  }
  assert.throws(() => cleanGraph(loop, color), /loop/)
  assert.throws(() => cleanGraph(base({ groups: [{ ...tintGroup, nodes: [...tintGroup.nodes, { id: 'in2', type: 'group_input', params: { name: 'amount' } }] }] }), color), /two inputs called "amount"/)
  assert.throws(() => cleanGraph({ nodes: [{ id: 'a/b', type: 'noise' }, { type: 'output' }] }, color), /can’t hold "\/"/)
})

test('the editor\'s edits: copy and paste with inner links, frames, grouping and ungrouping bake the same', () => {
  const g = cleanGraph(marble, color)
  const before = new GraphEval(g, 32).bake()
  // Copy two linked nodes and one more; paste brings fresh ids and only the link between copied nodes.
  const clip = copyNodes(g, null, ['w', 'warp', 'out'])!
  assert.deepEqual(clip.nodes.map((n) => n.id), ['w', 'warp'], 'the output is not copied')
  assert.equal(clip.links.length, 1)
  const pasted = pasteNodes(g, null, clip, 40, 40)
  assert.equal(pasted.ids.length, 2)
  const pg = cleanGraph(pasted.graph, color)
  assert.equal(pg.nodes.length, 8)
  assert.ok(pg.links.some((l) => l.from === pasted.ids[0] && l.to === pasted.ids[1] && l.input === 'value'), 'the inner link comes along')
  const w2 = pg.nodes.find((n) => n.id === pasted.ids[0])!
  assert.equal(w2.x, g.nodes.find((n) => n.id === 'w')!.x + 40)
  // Frames.
  const framed = cleanGraph(frameNodes(g, null, ['n', 'w'], 'Pattern').graph, color)
  assert.deepEqual(framed.frames![0].nodes, ['n', 'w'])
  assert.equal(cleanGraph(removeNodes(framed, null, ['n', 'w']), color).frames, undefined, 'a frame left empty goes')
  // Group the pattern nodes: same picture, a group node in their place.
  const grouped = groupNodes(g, null, ['n', 'w', 'warp'], 'Veins')
  const gg = cleanGraph(grouped.graph, color)
  assert.equal(gg.groups!.length, 1)
  assert.equal(gg.groups![0].name, 'Veins')
  assert.equal(gg.nodes.find((n) => n.id === grouped.node)!.type, 'group')
  assert.deepEqual(new GraphEval(gg, 32).bake(), before, 'grouped, it bakes the same')
  // Two results feeding outside: refused with a message that says why.
  assert.throws(() => groupNodes(g, null, ['ramp', 'r']), /gives one result/)
  // Ungroup: back to the same picture, the group gone.
  const un = ungroupNode(gg, null, grouped.node)
  const ug = cleanGraph(un.graph, color)
  assert.equal(ug.groups, undefined)
  assert.equal(ug.nodes.length, g.nodes.length)
  assert.deepEqual(new GraphEval(ug, 32).bake(), before, 'ungrouped, it bakes the same')
  // A group fed from outside: its input is plugged in, and ungrouping an unplugged input leaves a constant.
  const fed = groupNodes(g, null, ['ramp'], 'Colour')
  const fg = cleanGraph(fed.graph, color)
  assert.deepEqual(levelOf(fg, fg.groups![0].id).nodes.filter((n) => n.type === 'group_input').map((n) => n.params?.name), ['Warp'])
  assert.deepEqual(new GraphEval(fg, 32).bake(), before)
  // Pasting a group node into another graph brings its group along.
  const other = cleanGraph({ nodes: [{ id: 'o', type: 'output' }], links: [] }, color)
  const into = pasteNodes(other, null, copyNodes(gg, null, [grouped.node])!, 0, 0)
  const ig = cleanGraph(into.graph, color)
  assert.equal(ig.groups![0].name, 'Veins')
  // Pasting a group into its own group is refused when checked.
  const self = pasteNodes(gg, gg.groups![0].id, copyNodes(gg, null, [grouped.node])!, 0, 0)
  assert.throws(() => cleanGraph(self.graph, color), /holds itself/)
})
