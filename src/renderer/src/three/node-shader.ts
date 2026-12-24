// Live materials: a node graph turned into shader code that works out every
// pixel as it is drawn, so patterns stay sharp however close the view is. The
// patterns are the ones procedural.ts and nodes.ts compute, hash for hash, so
// the live picture and a baked one show the same bricks and the same veins.
//
// Text and numbers only, no graphics calls: renderer.ts puts the code into
// materials, node-bake.ts draws it into textures. Settings are uniforms and
// only the shape of the graph is code, so dragging a slider changes numbers
// and never compiles anything.
//
// In the shader `p` is a place on the square as textureValues sees it (0..1,
// y down), and `w` is how much of the square a pixel covers. Whatever is
// finer than a pixel fades to its average instead of shimmering.

import { flattenGraph, hexRgb, nodeTexture, param, type GraphNode, type NodeGraph } from './nodes'
import { scratchLines, tilingVector } from './procedural'
import type { TextureLayer } from './types'

/** Numbers a graph needs about the object it is on. */
export interface PlaceNumbers {
  /** The object's longest side, px. */
  extent: number
  /** Its bounds, px. */
  lo: [number, number, number]
  hi: [number, number, number]
}

/** A picture the shader reads: a blurred node, the object's places or shape, a stored picture, or the object's own paint. */
export type LiveInput =
  | { kind: 'blur'; name: string; node: string; size: number; radius: number; shader: LiveShader }
  | { kind: 'place'; name: string }
  | { kind: 'shape'; name: string; uses: ShapeChannel[] }
  | { kind: 'picture'; name: string; id: string }
  | { kind: 'paint'; name: string }

export type ShapeChannel = 'edges' | 'cavities' | 'occlusion'

export interface LiveOutputs {
  color: boolean
  roughness: boolean
  metalness: boolean
  /** Relief shown as shading: from bump and height. */
  relief: boolean
  height: boolean
  clearcoat: boolean
  emission: boolean
  opacity: boolean
}

export interface LiveShader {
  /** The same for graphs with the same code, whatever their settings. */
  key: string
  /** Uniforms, functions and `void sxEval( vec2 uv )`, which sets the sx* results below. */
  glsl: string
  outputs: LiveOutputs
  /** uSxN: vec4s. */
  numbers: Float32Array
  /** uSxI: ivec4s. */
  ints: Int32Array
  /** uSxData: RGBA floats, DATA_WIDTH wide (scratches), or null. */
  data: Float32Array | null
  inputs: LiveInput[]
  /** About how many layers of noise a pixel costs. */
  cost: number
}

/** Beyond this a graph is baked instead: too slow to work out for every pixel of a large picture. */
export const MAX_COST = 260
/** Pictures one live material may read, so the lights' shadow maps still fit (16 in all). */
export const MAX_INPUTS = 5
export const DATA_WIDTH = 1024
/** Relief is measured over this much of the square, as a 1024 px bake does: a brick's edge stays a small bevel. */
const BEVEL = 1 / 1024

/** An internal node: the object's own gradient or pattern, under a texture stack. Never saved. */
const PAINT_NODE = '__paint'

// ── Shader library ───────────────────────────────────────────────────────

const LIB: Record<string, string> = {
  hash: /* glsl */ `
uint sxHash( int x, int y, int s ) {
  uint h = ( uint( x ) * 0x27d4eb2du ) ^ ( uint( y ) * 0x165667b1u ) ^ ( uint( s ) * 0x9e3779b1u );
  h = ( h ^ ( h >> 15u ) ) * 0x85ebca6bu;
  h = ( h ^ ( h >> 13u ) ) * 0xc2b2ae35u;
  return h ^ ( h >> 16u );
}
float sxRand( int x, int y, int s ) { return float( sxHash( x, y, s ) ) * 2.3283064365386963e-10; }`,
  noise: /* glsl */ `
float sxGrad( int x, int y, int s, vec2 d ) {
  float a = sxRand( x, y, s ) * 6.283185307179586;
  return cos( a ) * d.x + sin( a ) * d.y;
}
float sxNoise1( vec2 x, int per, int s ) {
  vec2 i = floor( x ), f = x - i;
  ivec2 a = ivec2( i ) % per, b = ( a + 1 ) % per;
  vec2 t = f * f * f * ( f * ( f * 6.0 - 15.0 ) + 10.0 );
  float n0 = mix( sxGrad( a.x, a.y, s, f ), sxGrad( b.x, a.y, s, f - vec2( 1.0, 0.0 ) ), t.x );
  float n1 = mix( sxGrad( a.x, b.y, s, f - vec2( 0.0, 1.0 ) ), sxGrad( b.x, b.y, s, f - vec2( 1.0, 1.0 ) ), t.x );
  return mix( n0, n1, t.y ) * 1.41421356;
}
float sxNoise( vec2 p, vec2 w, int cells, int layers, int seed ) {
  float sum = 0.0, amp = 0.5, norm = 0.0, px = max( w.x, w.y );
  int per = cells;
  for ( int o = 0; o < layers; o ++ ) {
    // Layers finer than a pixel fade out.
    float seen = 1.0 - smoothstep( 0.5, 1.0, float( per ) * px );
    if ( seen > 0.0 ) sum += amp * seen * sxNoise1( p * float( per ), per, seed + o * 101 );
    norm += amp;
    amp *= 0.5;
    per *= 2;
  }
  return clamp( 0.5 + ( sum / norm ) * 0.62, 0.0, 1.0 );
}`,
  voronoi: /* glsl */ `
// Nearest and second nearest cell points, and those two cells.
void sxCells( vec2 p, int n, int seed, out vec2 d, out ivec2 cell ) {
  vec2 x = p * float( n );
  ivec2 at = ivec2( floor( x ) );
  d = vec2( 9.0 );
  cell = ivec2( 0 );
  for ( int j = - 1; j <= 1; j ++ ) {
    for ( int i = - 1; i <= 1; i ++ ) {
      ivec2 c = at + ivec2( i, j );
      ivec2 k = ( c % n + n ) % n;
      float r = distance( vec2( c ) + vec2( sxRand( k.x, k.y, seed ), sxRand( k.x, k.y, seed + 7 ) ), x );
      int id = k.y * n + k.x;
      if ( r < d.x ) {
        d = vec2( r, d.x );
        cell = ivec2( id, cell.x );
      } else if ( r < d.y ) {
        d.y = r;
        cell.y = id;
      }
    }
  }
}
// Cells smaller than a pixel fade to the pattern's average.
float sxCellFade( vec2 w, int n ) { return smoothstep( 0.6, 1.4, float( n ) * max( w.x, w.y ) ); }`,
  wave: /* glsl */ `
float sxWave( vec2 p, vec2 w, vec2 k, float warp, int seed ) {
  float push = 0.0;
  if ( warp > 0.0 ) push = ( sxNoise( p, w, 3, 3, seed ) - 0.5 ) * warp;
  float px = min( 1.0, dot( abs( k ), w ) + fwidth( push ) );
  float keep = px < 0.001 ? 1.0 : sin( 3.141592653589793 * px ) / ( 3.141592653589793 * px );
  return 0.5 + 0.5 * keep * sin( 6.283185307179586 * ( dot( k, p ) + push ) );
}`,
  checker: /* glsl */ `
// Which side of a run of lines one apart, +1 or -1, softened over a pixel.
float sxSide( float x, float px ) {
  float s = fract( x * 0.5 ) < 0.5 ? 1.0 : - 1.0;
  float d = min( fract( x ), 1.0 - fract( x ) );
  return s * min( 1.0, 2.0 * d / max( px, 1e-7 ) ) * ( 1.0 - smoothstep( 0.6, 1.4, px ) );
}
float sxChecker( vec2 p, vec2 w, vec2 k ) {
  float px = 2.0 * length( k * w ), py = 2.0 * length( k.yx * w );
  return 0.5 - 0.5 * sxSide( 2.0 * dot( k, p ), px ) * sxSide( 2.0 * ( k.x * p.y - k.y * p.x ), py );
}`,
  brick: /* glsl */ `
float sxBrick( vec2 p, vec2 w, int rows, int across, float mortar, int seed ) {
  float ry = p.y * float( rows );
  int row = int( floor( ry ) );
  float rx = p.x * float( across ) + float( row % 2 ) * 0.5;
  int col = int( floor( rx ) );
  float fx = rx - float( col ), fy = ry - float( row );
  // Distances from the joint in brick heights, each softened over its own pixel size.
  vec2 px = max( vec2( float( across ) * 2.0, float( rows ) ) * w, 1e-7 );
  float ex = min( fx, 1.0 - fx ) * 2.0 - mortar, ey = min( fy, 1.0 - fy ) - mortar;
  float body = clamp( ex / px.x + 0.5, 0.0, 1.0 ) * clamp( ey / px.y + 0.5, 0.0, 1.0 );
  float tone = body * ( 0.62 + 0.38 * sxRand( col % across, row % rows, seed ) );
  float even = 0.81 * ( 1.0 - mortar ) * ( 1.0 - 2.0 * mortar );
  return mix( tone, even, smoothstep( 0.5, 1.2, max( px.x * 0.5, px.y ) ) );
}`,
  scratches: /* glsl */ `
float sxScratches( vec2 p, vec2 w, int base, int grid, float even ) {
  float px = max( w.x, w.y ), best = 0.0;
  ivec2 c = min( ivec2( p * float( grid ) ), ivec2( grid - 1 ) );
  int at = base + c.y * grid + c.x;
  vec4 head = texelFetch( uSxData, ivec2( at % ${DATA_WIDTH}, at / ${DATA_WIDTH} ), 0 );
  int from = base + int( head.x ), count = int( head.y );
  for ( int i = 0; i < count; i ++ ) {
    int k = from + i;
    vec4 l = texelFetch( uSxData, ivec2( k % ${DATA_WIDTH}, k / ${DATA_WIDTH} ), 0 );
    // Its middle, its angle, and its length (whole part, 1/8192ths) with its depth (the rest).
    float size = floor( l.w ) / 8192.0, depth = fract( l.w );
    vec2 dir = vec2( cos( l.z ), sin( l.z ) );
    vec2 d = p - l.xy;
    d -= round( d );
    float t = clamp( dot( d, dir ), - 0.5 * size, 0.5 * size );
    float halfWide = 0.5 * ${BEVEL} * max( abs( dir.x ), abs( dir.y ) );
    float on = clamp( ( halfWide - length( d - dir * t ) ) / px + 0.5, 0.0, 1.0 ) * min( 1.0, 2.0 * halfWide / px );
    best = max( best, on * depth * ( 0.4 + 0.6 * ( 1.0 - abs( t / size ) * 2.0 ) ) );
  }
  return mix( best, even, smoothstep( 0.004, 0.012, px ) );
}`,
  surface: /* glsl */ `
float sxRand3( ivec3 c, int s ) {
  uint h = ( uint( c.x ) * 374761393u ) ^ ( uint( c.y ) * 668265263u ) ^ ( uint( c.z ) * 2147483647u ) ^ ( uint( s ) * 1274126177u );
  h = ( h ^ ( h >> 13u ) ) * 1274126177u;
  return float( h ^ ( h >> 16u ) ) * 2.3283064370807974e-10;
}
float sxValue3( vec3 x, int s ) {
  vec3 i = floor( x ), f = x - i, t = f * f * ( 3.0 - 2.0 * f );
  ivec3 c = ivec3( i );
  vec4 lo = vec4( sxRand3( c, s ), sxRand3( c + ivec3( 1, 0, 0 ), s ), sxRand3( c + ivec3( 0, 1, 0 ), s ), sxRand3( c + ivec3( 1, 1, 0 ), s ) );
  vec4 hi = vec4( sxRand3( c + ivec3( 0, 0, 1 ), s ), sxRand3( c + ivec3( 1, 0, 1 ), s ), sxRand3( c + ivec3( 0, 1, 1 ), s ), sxRand3( c + ivec3( 1, 1, 1 ), s ) );
  vec4 z = mix( lo, hi, t.z );
  vec2 y = mix( z.xy, z.zw, t.y );
  return mix( y.x, y.y, t.x );
}
float sxSurface( vec3 at, float px, float scale, int seed ) {
  float amp = 0.5, f = scale, sum = 0.0;
  for ( int o = 0; o < 4; o ++ ) {
    float seen = 1.0 - smoothstep( 0.5, 1.0, f * px );
    sum += amp * ( seen > 0.0 ? mix( 0.5, sxValue3( at * f, seed + o ), seen ) : 0.5 );
    amp *= 0.5;
    f *= 2.03;
  }
  return sum / 0.9375;
}`,
  bicubic: /* glsl */ `
vec4 sxWeights( float t ) {
  float t2 = t * t, t3 = t2 * t;
  return 0.5 * vec4( - t3 + 2.0 * t2 - t, 3.0 * t3 - 5.0 * t2 + 2.0, - 3.0 * t3 + 4.0 * t2 + t, t3 - t2 );
}
// A smooth curve through the pixels of a repeating picture (soft pictures have no corners to lose).
float sxSmooth( sampler2D t, vec2 p, vec2 w ) {
  int size = textureSize( t, 0 ).x;
  float px = max( w.x, w.y ) * float( size );
  float sum = 0.0;
  if ( px > 1.5 ) sum = textureLod( t, p, log2( px ) ).r;
  else {
    vec2 x = p * float( size ) - 0.5, i = floor( x );
    vec4 a = sxWeights( x.x - i.x ), b = sxWeights( x.y - i.y );
    ivec2 c = ivec2( i ) - 1 + size;
    for ( int j = 0; j < 4; j ++ ) {
      int y = ( c.y + j ) % size;
      sum += b[ j ] * dot( a, vec4( texelFetch( t, ivec2( c.x % size, y ), 0 ).r, texelFetch( t, ivec2( ( c.x + 1 ) % size, y ), 0 ).r,
        texelFetch( t, ivec2( ( c.x + 2 ) % size, y ), 0 ).r, texelFetch( t, ivec2( ( c.x + 3 ) % size, y ), 0 ).r ) );
    }
  }
  return sum;
}`,
  picture: /* glsl */ `
vec4 sxPicture( sampler2D t, vec2 p, vec2 w, float repeat ) {
  return textureGrad( t, p * repeat, vec2( w.x * repeat, 0.0 ), vec2( 0.0, w.y * repeat ) );
}`,
  maths: /* glsl */ `
float sxLum( vec3 c ) { return dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ); }
float sxPow( float a, float b ) { return a <= 0.0 ? ( b > 0.0 ? 0.0 : ( b == 0.0 ? 1.0 : 1e30 ) ) : pow( a, b ); }
float sxFinite( float v ) { return abs( v ) < 1e29 ? v : 0.0; }
float sxDivide( float a, float b ) { return abs( b ) < 1e-6 ? 0.0 : a / b; }
float sxOver( float d ) { return clamp( d / max( fwidth( d ), 1e-7 ) + 0.5, 0.0, 1.0 ); }
float sxArea( float x ) { return x < 0.0 ? 0.0 : ( x < 1.0 ? 0.5 * x * x : x - 0.5 ); }
// clamp( x, 0, 1 ) averaged over the pixel, so a steep range doesn't make jagged edges.
float sxRange( float x ) {
  float px = min( fwidth( x ), 1e4 );
  float c = clamp( x, - px, 1.0 + px );
  return px < 0.002 ? clamp( x, 0.0, 1.0 ) : ( sxArea( c + 0.5 * px ) - sxArea( c - 0.5 * px ) ) / px;
}
vec3 sxOverlay( vec3 a, vec3 b ) { return mix( 2.0 * a * b, 1.0 - 2.0 * ( 1.0 - a ) * ( 1.0 - b ), step( 0.5, a ) ); }`,
  place: /* glsl */ `
vec3 sxPlace( vec2 p ) { return textureLod( uSxPlace, p, 0.0 ).xyz; }`
}
const LIB_ORDER = ['maths', 'hash', 'noise', 'voronoi', 'wave', 'checker', 'brick', 'scratches', 'surface', 'bicubic', 'picture', 'place']
const LIB_NEEDS: Record<string, string[]> = { noise: ['hash'], voronoi: ['hash'], wave: ['noise', 'hash'], brick: ['hash'] }

/** What each Voronoi output averages, for cells smaller than a pixel (measured over a 1024 px bake). */
export const VORONOI_EVEN = { cells: 0.504, cracks: 0.715, random: 0.5 }

// ── Compiling ────────────────────────────────────────────────────────────

type Kind = 'value' | 'color'
interface Expr {
  kind: Kind
  /** A variable or uniform, never a longer expression. */
  at: string
}

/** One function body: every node in it is worked out at the same place. */
interface Scope {
  lines: string[]
  known: Map<string, Expr>
}

const TYPE: Record<Kind, string> = { value: 'float', color: 'vec3' }
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

class Compiler {
  readonly numbers: number[] = []
  readonly ints: number[] = []
  readonly inputs: LiveInput[] = []
  readonly functions: string[] = []
  readonly used = new Set<string>(['maths'])
  cost = 0
  private data: number[] = []
  private byId: Map<string, GraphNode>
  private into = new Map<string, Map<string, string>>()
  private slots = new Map<string, string>()
  private made = new Map<string, { name: string; kind: Kind; cost: number }>()
  private free = 0
  private names = 0

  constructor(readonly graph: NodeGraph, readonly place: PlaceNumbers | null) {
    this.byId = new Map(graph.nodes.map((n) => [n.id, n]))
    for (const l of graph.links) {
      if (!this.into.has(l.to)) this.into.set(l.to, new Map())
      this.into.get(l.to)!.set(l.input, l.from)
    }
  }

  /** A number as a uniform, packed four to a vec4. The same `id` gives the same one. */
  num(id: string, v: number): string {
    const known = this.slots.get(id)
    if (known) return known
    if (this.free % 4 === 0) {
      this.free = this.numbers.length
      this.numbers.push(0, 0, 0, 0)
    }
    this.numbers[this.free] = Number.isFinite(v) ? v : 0
    const name = `uSxN[ ${this.free >> 2} ].${'xyzw'[this.free & 3]}`
    this.free++
    this.slots.set(id, name)
    return name
  }

  private vec(id: string, v: number[], swizzle: string): string {
    const known = this.slots.get(id)
    if (known) return known
    const i = this.numbers.length
    this.numbers.push(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 0)
    const name = `uSxN[ ${i >> 2} ].${swizzle}`
    this.slots.set(id, name)
    return name
  }

  private int(id: string, v: number): string {
    const known = this.slots.get(id)
    if (known) return known
    const i = this.ints.length
    this.ints.push(v | 0)
    const name = `uSxI[ ${i >> 2} ].${'xyzw'[i & 3]}`
    this.slots.set(id, name)
    return name
  }

  from(node: string, input: string): string | undefined {
    return this.into.get(node)?.get(input)
  }

  private let(s: Scope, kind: Kind, code: string): Expr {
    const at = `v${this.names++}`
    s.lines.push(`${TYPE[kind]} ${at} = ${code};`)
    return { kind, at }
  }

  asValue(e: Expr): string {
    return e.kind === 'value' ? e.at : `sxLum( ${e.at} )`
  }
  asColor(e: Expr): string {
    return e.kind === 'color' ? e.at : `vec3( ${e.at} )`
  }

  /** What is plugged into a value input, or the input's own setting. */
  private value(s: Scope, n: GraphNode, input: string): string {
    const from = this.from(n.id, input)
    return from ? this.asValue(this.node(s, from)) : this.num(`${n.id}.${input}`, Number(param(n, input) ?? 0.5))
  }

  private color(s: Scope, n: GraphNode, input: string): string {
    const from = this.from(n.id, input)
    return from ? this.asColor(this.node(s, from)) : this.vec(`${n.id}.${input}`, hexRgb(String(param(n, input) ?? '#808080')), 'rgb')
  }

  /** A node and all it reads as a function of the place, for reading it somewhere else (warps, slopes). */
  fn(id: string): { name: string; kind: Kind } {
    const known = this.made.get(id)
    if (known) {
      // Worked out again on every call.
      this.cost += known.cost
      return known
    }
    const before = this.cost
    const s: Scope = { lines: [], known: new Map() }
    const e = this.node(s, id)
    const f = { name: `sxAt${this.made.size}`, kind: e.kind, cost: this.cost - before }
    this.functions.push(`${TYPE[e.kind]} ${f.name}( vec2 p, vec2 w ) {\n  ${s.lines.join('\n  ')}\n  return ${e.at};\n}`)
    this.made.set(id, f)
    return f
  }

  private lib(name: string): void {
    for (const d of LIB_NEEDS[name] ?? []) this.used.add(d)
    this.used.add(name)
  }

  private input(make: LiveInput, same: (i: LiveInput) => boolean): string {
    const known = this.inputs.find(same)
    if (known) return known.name
    this.inputs.push(make)
    return make.name
  }

  node(s: Scope, id: string): Expr {
    const known = s.known.get(id)
    if (known) return known
    const n = this.byId.get(id)
    if (!n) throw new Error(`There is no node "${id}".`)
    const e = this.compute(s, n)
    s.known.set(id, e)
    return e
  }

  private compute(s: Scope, n: GraphNode): Expr {
    this.cost += 0.1
    const tex = nodeTexture(n)
    if (tex) return this.let(s, 'value', this.texture(n.id, tex))
    switch (n.type) {
      case 'value':
        return { kind: 'value', at: this.num(`${n.id}.value`, clamp01(param(n, 'value'))) }
      case 'color':
        return { kind: 'color', at: this.color(s, n, 'color') }
      case 'reroute':
      case 'group_output': {
        const from = this.from(n.id, n.type === 'reroute' ? 'in' : 'value')
        return from ? this.node(s, from) : this.let(s, 'value', '0.5')
      }
      case 'gradient': {
        if (param<string>(n, 'mode') === 'radial') return this.let(s, 'value', 'clamp( 1.0 - length( p - 0.5 ) * 2.0, 0.0, 1.0 )')
        const a = (param<number>(n, 'angle') * Math.PI) / 180, k = Math.abs(Math.cos(a)) + Math.abs(Math.sin(a))
        return this.let(s, 'value', `clamp( 0.5 + dot( p - 0.5, ${this.vec(`${n.id}.dir`, [Math.cos(a) / k, Math.sin(a) / k], 'xy')} ), 0.0, 1.0 )`)
      }
      case 'ramp':
        return this.ramp(s, n)
      case 'mix':
        return this.mix(s, n)
      case 'math':
        return this.math(s, n)
      case 'map_range': {
        const v = this.value(s, n, 'value')
        const f0 = param<number>(n, 'from_min'), span = param<number>(n, 'from_max') - f0 || 1e-6
        const t0 = param<number>(n, 'to_min'), t1 = param<number>(n, 'to_max')
        const range = this.let(s, 'value', `sxRange( ( ${v} - ${this.num(`${n.id}.f0`, f0)} ) * ${this.num(`${n.id}.span`, 1 / span)} )`)
        return this.let(s, 'value', `clamp( mix( ${this.num(`${n.id}.t0`, t0)}, ${this.num(`${n.id}.t1`, t1)}, ${range.at} ), 0.0, 1.0 )`)
      }
      case 'invert':
        return this.let(s, 'value', `1.0 - ${this.value(s, n, 'value')}`)
      case 'warp':
        return this.warp(s, n)
      case 'blur':
        return this.blur(s, n)
      case 'edges':
      case 'cavities':
      case 'occlusion': {
        if (!this.place) return this.let(s, 'value', n.type === 'occlusion' ? '1.0' : '0.0')
        const t = this.input({ kind: 'shape', name: 'uSxShape', uses: [] }, (i) => i.kind === 'shape')
        const shape = this.inputs.find((i) => i.kind === 'shape')
        if (shape?.kind === 'shape' && !shape.uses.includes(n.type as ShapeChannel)) shape.uses.push(n.type as ShapeChannel)
        this.lib('picture')
        const c = `sxPicture( ${t}, p, w, 1.0 ).${n.type === 'edges' ? 'r' : n.type === 'cavities' ? 'g' : 'b'}`
        return this.let(s, 'value', n.type === 'occlusion' ? c : `clamp( ${c} * ${this.num(`${n.id}.amount`, param(n, 'amount'))}, 0.0, 1.0 )`)
      }
      case 'position': {
        const axis = param<string>(n, 'axis')
        if (!this.place) return this.let(s, 'value', axis === 'x' ? 'p.x' : axis === 'y' ? '1.0 - p.y' : '0.5')
        const c = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
        const at = this.placeAt(s), lo = this.place.lo[c], span = this.place.hi[c] - lo
        // A flat side has no length along the axis: halfway.
        const k = this.vec(`${n.id}.span`, span > 0 ? [1 / span, -lo / span] : [0, 0.5], 'xy')
        return this.let(s, 'value', `clamp( ${at}.${axis} * ${k}.x + ${k}.y, 0.0, 1.0 )`)
      }
      case 'surface_noise': {
        const scale = param<number>(n, 'scale'), seed = param<number>(n, 'seed')
        if (!this.place) return this.let(s, 'value', this.texture(n.id, { kind: 'noise', channel: 'color', scale: Math.max(1, Math.round(scale)), detail: 4, seed }))
        this.lib('surface')
        this.cost += 4
        const at = this.placeAt(s)
        const px = this.let(s, 'value', `length( fwidth( ${at} ) )`)
        return this.let(s, 'value', `sxSurface( ${at}, ${px.at}, ${this.num(`${n.id}.scale`, Math.max(0.1, scale) / this.place.extent)}, ${this.int(`${n.id}.seed`, seed)} )`)
      }
      case 'image': {
        const pic = param<string>(n, 'picture')
        if (!pic) return this.let(s, 'color', 'vec3( 0.5 )')
        const t = this.input({ kind: 'picture', name: `uSxPicture${this.inputs.length}`, id: pic }, (i) => i.kind === 'picture' && i.id === pic)
        this.lib('picture')
        return this.let(s, 'color', `sxPicture( ${t}, p, w, ${this.num(`${n.id}.repeat`, Math.max(1, Math.round(param<number>(n, 'repeat'))))} ).rgb`)
      }
      case PAINT_NODE: {
        const t = this.input({ kind: 'paint', name: 'uSxPaint' }, (i) => i.kind === 'paint')
        this.lib('picture')
        return this.let(s, 'color', `sxPicture( ${t}, p, w, 1.0 ).rgb`)
      }
      default:
        return this.let(s, 'value', '0.5')
    }
  }

  /** Where on the object the pixel is, px. */
  private placeAt(s: Scope): string {
    const known = s.known.get('@place')
    if (known) return known.at
    this.input({ kind: 'place', name: 'uSxPlace' }, (i) => i.kind === 'place')
    this.lib('place')
    const e = this.let(s, 'color', 'sxPlace( p )')
    s.known.set('@place', e)
    return e.at
  }

  private texture(id: string, t: TextureLayer): string {
    const seed = this.int(`${id}.seed`, Math.round(t.seed ?? 1) * 7919 + 17)
    const cells = Math.max(1, Math.min(256, Math.round(t.scale ?? 4)))
    const scale = (): string => this.int(`${id}.scale`, cells)
    const dir = (): string => this.vec(`${id}.dir`, tilingVector(cells, t.angle ?? 0), 'xy')
    this.lib(t.kind)
    switch (t.kind) {
      case 'noise': {
        const layers = Math.max(1, Math.min(8, Math.round(t.detail ?? 4)))
        this.cost += layers
        return `sxNoise( p, w, ${scale()}, ${this.int(`${id}.layers`, layers)}, ${seed} )`
      }
      case 'voronoi': {
        this.cost += 3
        const mode = (t.detail ?? 0) < 0 ? 'random' : (t.detail ?? 0) >= 0.5 ? 'cracks' : 'cells'
        const f = `sxVoronoi_${mode}`
        if (!this.functions.some((x) => x.includes(`float ${f}(`))) {
          const v = mode === 'cells'
            ? 'min( 1.0, d.x / 0.85 )'
            : mode === 'cracks'
              ? 'min( 1.0, ( d.y - d.x ) * 4.0 )'
              // The two cells blend over the pixel their border crosses.
              : 'mix( sxRand( cell.y, 0, seed + 31 ), sxRand( cell.x, 0, seed + 31 ), clamp( 0.5 + 0.5 * ( d.y - d.x ) / max( float( n ) * max( w.x, w.y ), 1e-7 ), 0.0, 1.0 ) )'
          this.functions.push(`float ${f}( vec2 p, vec2 w, int n, int seed ) {\n  vec2 d;\n  ivec2 cell;\n  sxCells( p, n, seed, d, cell );\n  return mix( ${v}, ${VORONOI_EVEN[mode].toFixed(3)}, sxCellFade( w, n ) );\n}`)
        }
        return `${f}( p, w, ${scale()}, ${seed} )`
      }
      case 'wave': {
        const warp = Math.max(0, Math.min(8, t.detail ?? 0))
        this.cost += warp > 0 ? 3.3 : 0.3
        return `sxWave( p, w, ${dir()}, ${this.num(`${id}.warp`, warp)}, ${seed} )`
      }
      case 'checker':
        this.cost += 0.2
        return `sxChecker( p, w, ${dir()} )`
      case 'brick': {
        this.cost += 0.4
        const mortar = Math.max(0.01, Math.min(0.4, 0.06 * (t.detail ?? 1)))
        return `sxBrick( p, w, ${scale()}, ${this.int(`${id}.across`, Math.max(1, Math.round(cells / 2)))}, ${this.num(`${id}.mortar`, mortar)}, ${seed} )`
      }
      case 'scratches': {
        const g = scratchGrid(t)
        this.cost += 1 + g.dense * 0.15
        if (!this.slots.has(`${id}.base`)) {
          this.int(`${id}.base`, this.data.length / 4)
          for (const v of g.data) this.data.push(v)
        }
        return `sxScratches( p, w, ${this.int(`${id}.base`, 0)}, ${GRID}, ${this.num(`${id}.even`, g.even)} )`
      }
    }
  }

  private ramp(s: Scope, n: GraphNode): Expr {
    const stops = param<{ at: number; color: string }[]>(n, 'stops')
    const fac = this.let(s, 'value', `clamp( ${this.value(s, n, 'fac')}, 0.0, 1.0 )`)
    if (!stops.length) return this.let(s, 'color', `vec3( ${fac.at} )`)
    const key = `${n.id}.stops`
    if (!this.slots.has(key)) {
      this.slots.set(key, String(this.numbers.length >> 2))
      for (const st of stops) this.numbers.push(...hexRgb(st.color), st.at)
    }
    const at = Number(this.slots.get(key))
    const name = `sxRamp${at}`
    if (!this.functions.some((f) => f.includes(`vec3 ${name}(`))) {
      const u = (i: number): string => `uSxN[ ${at + i} ]`
      const lines = [`vec3 c = ${u(0)}.rgb;`]
      for (let i = 1; i < stops.length; i++) {
        lines.push(`if ( t > ${u(i - 1)}.w ) c = mix( ${u(i - 1)}.rgb, ${u(i)}.rgb, clamp( ( t - ${u(i - 1)}.w ) / max( ${u(i)}.w - ${u(i - 1)}.w, 1e-6 ), 0.0, 1.0 ) );`)
      }
      this.functions.push(`vec3 ${name}( float t ) {\n  ${lines.join('\n  ')}\n  return c;\n}`)
    }
    this.cost += 0.1 + stops.length * 0.03
    const px = this.let(s, 'value', `fwidth( ${fac.at} )`)
    // Four looks across the pixel: colour steps closer together than a pixel blend.
    return this.let(s, 'color', `0.25 * ( ${[-0.375, -0.125, 0.125, 0.375].map((k) => `${name}( ${fac.at} ${k < 0 ? '-' : '+'} ${Math.abs(k)} * ${px.at} )`).join(' + ')} )`)
  }

  private mix(s: Scope, n: GraphNode): Expr {
    const k = this.value(s, n, 'fac')
    const a = this.color(s, n, 'a'), b = this.color(s, n, 'b')
    const top: Record<string, string> = {
      multiply: `${a} * ${b}`, screen: `1.0 - ( 1.0 - ${a} ) * ( 1.0 - ${b} )`, overlay: `sxOverlay( ${a}, ${b} )`,
      add: `${a} + ${b}`, subtract: `${a} - ${b}`, darken: `min( ${a}, ${b} )`, lighten: `max( ${a}, ${b} )`
    }
    return this.let(s, 'color', `clamp( mix( ${a}, ${top[param<string>(n, 'mode')] ?? b}, clamp( ${k}, 0.0, 1.0 ) ), 0.0, 1.0 )`)
  }

  private math(s: Scope, n: GraphNode): Expr {
    const a = this.value(s, n, 'a'), b = this.value(s, n, 'b')
    const code: Record<string, string> = {
      add: `${a} + ${b}`, subtract: `${a} - ${b}`, divide: `sxDivide( ${a}, ${b} )`, power: `sxPow( ${a}, ${b} )`,
      min: `min( ${a}, ${b} )`, max: `max( ${a}, ${b} )`, difference: `abs( ${a} - ${b} )`, step: `sxOver( ${a} - ${b} )`
    }
    const v = code[param<string>(n, 'op')] ?? `${a} * ${b}`
    return this.let(s, 'value', param<string>(n, 'clamp') !== 'off' ? `clamp( ${v}, 0.0, 1.0 )` : `sxFinite( ${v} )`)
  }

  private warp(s: Scope, n: GraphNode): Expr {
    const from = this.from(n.id, 'value')
    // A plain number is the same everywhere: nothing to push around.
    if (!from) return { kind: 'value', at: this.value(s, n, 'value') }
    const by = this.value(s, n, 'by')
    const f = this.fn(from)
    const at = `q${this.names++}`
    s.lines.push(
      `vec2 ${at} = p + vec2( 1.0, 0.7 ) * ( ( ${by} - 0.5 ) * 2.0 * ${this.num(`${n.id}.amount`, param(n, 'amount'))} );`,
      // Where the push squeezes the pattern, a pixel covers more of it.
      `vec2 ${at}w = clamp( fwidth( ${at} ), w, w * 4.0 );`
    )
    const call = `${f.name}( fract( ${at} ), ${at}w )`
    return this.let(s, 'value', f.kind === 'value' ? call : `sxLum( ${call} )`)
  }

  /** A blur needs a pixel's neighbours: just what goes into it is drawn to a picture, blurred and read back. */
  private blur(s: Scope, n: GraphNode): Expr {
    const from = this.from(n.id, 'value')
    const radius = param<number>(n, 'radius')
    if (!from) return { kind: 'value', at: this.value(s, n, 'value') }
    if (Math.round(radius) < 1) {
      const e = this.node(s, from)
      return e.kind === 'value' ? e : this.let(s, 'value', this.asValue(e))
    }
    // The smallest blur gets a finer picture, or its own pixels would show.
    const size = radius < 1.5 ? 2048 : 1024
    const name = this.input(
      { kind: 'blur', name: `uSxBlur${this.inputs.length}`, node: n.id, size, radius: Math.round((Math.round(radius) * size) / 1024), shader: compileField(this.graph, from, this.place) },
      (i) => i.kind === 'blur' && i.node === n.id
    )
    this.lib('bicubic')
    this.cost += 1
    return this.let(s, 'value', `sxSmooth( ${name}, p, w )`)
  }

  /** The finished code around the body of sxEval. */
  finish(globals: string[], body: string[], outputs: LiveOutputs): LiveShader {
    while (this.ints.length % 4) this.ints.push(0)
    const glsl = [
      `uniform vec4 uSxN[ ${Math.max(1, this.numbers.length >> 2)} ];`,
      `uniform highp ivec4 uSxI[ ${Math.max(1, this.ints.length >> 2)} ];`,
      ...(this.data.length ? ['uniform highp sampler2D uSxData;'] : []),
      ...this.inputs.map((i) => `uniform highp sampler2D ${i.name};`),
      ...globals,
      ...LIB_ORDER.filter((n) => this.used.has(n)).map((n) => LIB[n].trim()),
      ...this.functions,
      `void sxEval( vec2 uv ) {
  vec2 gx = dFdx( uv ), gy = dFdy( uv );
  vec2 w = max( sqrt( gx * gx + gy * gy ), vec2( 1e-7 ) );
  // Just past the edge (a pixel half off the object) stays at the edge; further out the square repeats.
  vec2 near = step( - 2.0 * w - 1e-4, uv ) * step( uv, 1.0 + 2.0 * w + 1e-4 );
  vec2 p = min( mix( fract( uv ), clamp( uv, 0.0, 1.0 ), near ), 0.9999999 );
  p.y = min( 1.0 - p.y, 0.9999999 );
  ${body.join('\n  ')}
}`
    ].join('\n')
    // Whole rows.
    while (this.data.length % (DATA_WIDTH * 4)) this.data.push(0)
    return {
      key: hashText(glsl), glsl, outputs,
      numbers: Float32Array.from(this.numbers.length ? this.numbers : [0, 0, 0, 0]),
      ints: Int32Array.from(this.ints.length ? this.ints : [0, 0, 0, 0]),
      data: this.data.length ? Float32Array.from(this.data) : null,
      inputs: this.inputs, cost: this.cost
    }
  }
}

const NO_OUTPUTS: LiveOutputs = { color: false, roughness: false, metalness: false, relief: false, height: false, clearcoat: false, emission: false, opacity: false }

/** One node of a (flat) graph as a shader that sets `sxValue`. */
export function compileField(graph: NodeGraph, id: string, place: PlaceNumbers | null = null): LiveShader {
  const c = new Compiler(graph, place)
  const s: Scope = { lines: [], known: new Map() }
  const e = c.node(s, id)
  return c.finish(['float sxValue = 0.0;'], [...s.lines, `sxValue = ${c.asValue(e)};`], NO_OUTPUTS)
}

/**
 * A graph as a shader. `sxEval( uv )` sets, for the outputs that are plugged
 * in: sxColor (sRGB), sxRough, sxMetal, sxCoat, sxEmission (sRGB), sxOpacity,
 * sxHeight (0..1), and sxNormal (tangent space, from bump and height).
 * `coarse`: the shape already carries this share of the relief
 * (MaterialSpec.coarse), read from uSxCoarse and taken off.
 */
export function compileLive(input: NodeGraph, opts: { place?: PlaceNumbers | null; coarse?: number } = {}): LiveShader {
  const graph = flattenGraph(input)
  const c = new Compiler(graph, opts.place ?? null)
  const out = graph.nodes.find((n) => n.type === 'output')
  const outputs: LiveOutputs = { ...NO_OUTPUTS }
  const s: Scope = { lines: [], known: new Map() }
  const globals: string[] = []
  const body: string[] = []
  if (out) {
    const drive = (input: string, name: string, kind: Kind): boolean => {
      const from = c.from(out.id, input)
      if (!from) return false
      globals.push(`${TYPE[kind]} ${name} = ${TYPE[kind]}( 0.0 );`)
      const e = c.node(s, from)
      s.lines.push(`${name} = clamp( ${kind === 'color' ? c.asColor(e) : c.asValue(e)}, 0.0, 1.0 );`)
      return true
    }
    outputs.color = drive('color', 'sxColor', 'color')
    outputs.roughness = drive('roughness', 'sxRough', 'value')
    outputs.metalness = drive('metalness', 'sxMetal', 'value')
    outputs.clearcoat = drive('clearcoat', 'sxCoat', 'value')
    outputs.emission = drive('emission', 'sxEmission', 'color')
    outputs.opacity = drive('opacity', 'sxOpacity', 'value')
    outputs.height = drive('height', 'sxHeight', 'value')
    const bump = c.from(out.id, 'bump'), height = c.from(out.id, 'height')
    if (bump || height) {
      outputs.relief = true
      globals.push('vec3 sxNormal = vec3( 0.0, 0.0, 1.0 );')
      const terms: string[] = []
      const add = (id: string, k?: string): void => {
        const f = c.fn(id)
        // Read at four places in all; the first is counted already.
        for (let i = 0; i < 3; i++) c.fn(id)
        const v = f.kind === 'value' ? `${f.name}( q, w )` : `sxLum( ${f.name}( q, w ) )`
        terms.push(k ? `${v} * ${k}` : v)
      }
      if (bump) add(bump, c.num('@strength', param(out, 'strength')))
      if (height) add(height)
      let taken = ''
      if (opts.coarse) {
        globals.push('uniform highp sampler2D uSxCoarse;')
        taken = ` - ${c.num('@coarse', opts.coarse)} * textureLod( uSxCoarse, vec2( q.x, 1.0 - q.y ), 0.0 ).r`
      }
      c.functions.push(`float sxRelief( vec2 at, vec2 w ) {\n  vec2 q = fract( at );\n  return ${terms.join(' + ')}${taken};\n}`)
      const hard = [bump, height].some((id) => id && isHard(graph, id)) ? 1 : 0
      body.push(
        // How far apart the slope is measured: like a 1024 px bake, but down to a pixel for smooth patterns seen close.
        `vec2 e = max( 0.5 * w, min( vec2( ${BEVEL} ), mix( w, vec2( ${BEVEL} ), ${c.num('@hard', hard)} ) ) );`,
        'float hl = sxRelief( p - vec2( e.x, 0.0 ), w ), hr = sxRelief( p + vec2( e.x, 0.0 ), w );',
        'float hu = sxRelief( p - vec2( 0.0, e.y ), w ), hd = sxRelief( p + vec2( 0.0, e.y ), w );',
        // heightToNormals's strength, whatever the distance.
        'sxNormal = normalize( vec3( ( hl - hr ) * 0.02 / e.x, ( hd - hu ) * 0.02 / e.y, 1.0 ) );'
      )
    }
  }
  return c.finish(globals, [...s.lines, ...body], outputs)
}

/** Whether a node's value jumps (bricks, chips, steps), so its slope needs a bevel to be measured over. */
function isHard(g: NodeGraph, id: string): boolean {
  const seen = new Set<string>(), todo = [id]
  while (todo.length) {
    const at = todo.pop()!
    if (seen.has(at)) continue
    seen.add(at)
    const n = g.nodes.find((x) => x.id === at)
    if (!n) continue
    if (['checker', 'brick', 'scratches', 'image', 'edges', 'cavities'].includes(n.type)) return true
    if (n.type === 'voronoi' && param<string>(n, 'mode') === 'random') return true
    if (n.type === 'math' && param<string>(n, 'op') === 'step') return true
    if (n.type === 'map_range' && Math.abs(param<number>(n, 'from_max') - param<number>(n, 'from_min')) < 0.1) return true
    if (n.type === 'ramp' && param<{ at: number }[]>(n, 'stops').some((x, i, st) => i > 0 && x.at - st[i - 1].at < 0.04)) return true
    // A blur takes the jumps out.
    if (n.type === 'blur' && param<number>(n, 'radius') >= 1) continue
    for (const l of g.links) if (l.to === at) todo.push(l.from)
  }
  return false
}

/** Why a compiled graph can't be drawn live, or null when it can. */
export function liveProblem(s: LiveShader): string | null {
  if (s.cost > MAX_COST) return `too much to work out for every pixel (${Math.round(s.cost)})`
  if (s.glsl.length > 60_000 || s.numbers.length > 1600) return 'too long'
  if (s.inputs.length > MAX_INPUTS) return 'too many pictures and blurs'
  for (const i of s.inputs) {
    const inner = i.kind === 'blur' ? liveProblem(i.shader) : null
    if (inner) return inner
  }
  return null
}

/** A short name for a text: two 32-bit hashes. */
export function hashText(text: string): string {
  let a = 0x811c9dc5, b = 0x9747b28c
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x5bd1e995)
    b ^= b >>> 13
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36)
}

// ── Scratches ────────────────────────────────────────────────────────────

const GRID = 64
interface ScratchGrid {
  /** RGBA texels: one per grid cell (where its scratches start, how many), then the scratches. */
  data: Float32Array
  /** The pattern's average. */
  even: number
  /** Most scratches in one cell. */
  dense: number
}
const grids = new Map<string, ScratchGrid>()

/** The scratches sorted into a grid, so a pixel looks only at those near it. */
export function scratchGrid(t: TextureLayer): ScratchGrid {
  const key = `${Math.round(t.scale ?? 4)}|${t.angle ?? 0}|${Math.round(t.seed ?? 1)}`
  const known = grids.get(key)
  if (known) return known
  const cells: number[][] = Array.from({ length: GRID * GRID }, () => [])
  const texels: number[] = []
  let covered = 0
  const REACH = 0.005
  const cellOf = (v: number): number => (((Math.floor(v * GRID) % GRID) + GRID) % GRID)
  scratchLines(t).forEach((l, i) => {
    const c = Math.cos(l.angle), s = Math.sin(l.angle)
    // The bake draws pixel (x, y) from the number at its corner: its middle is half a pixel on.
    const mx = l.x + (c * l.length) / 2 + BEVEL / 2, my = l.y + (s * l.length) / 2 + BEVEL / 2
    texels.push(mx - Math.floor(mx), my - Math.floor(my), l.angle, Math.floor(l.length * 8192) + Math.min(0.999, l.depth))
    covered += l.length * BEVEL * l.depth * 0.7
    const half = l.length / 2 + REACH, steps = Math.ceil(half * 2 * GRID * 3)
    const near = new Set<number>()
    for (let k = 0; k <= steps; k++) {
      const a = -half + (2 * half * k) / steps
      for (const side of [-REACH, 0, REACH]) near.add(cellOf(my + s * a + c * side) * GRID + cellOf(mx + c * a - s * side))
    }
    for (const at of near) cells[at].push(i)
  })
  const data = new Float32Array((GRID * GRID + cells.reduce((n, c) => n + c.length, 0)) * 4)
  let at = GRID * GRID, dense = 0
  cells.forEach((list, c) => {
    data[c * 4] = at
    data[c * 4 + 1] = list.length
    dense = Math.max(dense, list.length)
    for (const i of list) {
      for (let k = 0; k < 4; k++) data[at * 4 + k] = texels[i * 4 + k]
      at++
    }
  })
  const out: ScratchGrid = { data, even: 1 - Math.exp(-covered), dense }
  if (grids.size > 16) grids.delete(grids.keys().next().value!)
  grids.set(key, out)
  return out
}

// ── Texture stacks ───────────────────────────────────────────────────────

/** What a texture stack needs to know about the object under it. */
export interface StackBase {
  color: string
  roughness: number
  metalness: number
  /** The object has a gradient or pattern of its own under the textures. */
  painted: boolean
  /** The ends of the ramp a colour layer without its own colours gets. */
  dark: string
  light: string
}

/**
 * The graph that computes exactly what a texture stack bakes (graphFromStack
 * makes a tidier one for the editor, which differs a little).
 */
export function stackGraph(layers: TextureLayer[], base: StackBase): NodeGraph {
  const g: NodeGraph = { nodes: [], links: [] }
  const add = (type: string, params: Record<string, unknown> = {}, from: Record<string, string | null> = {}): string => {
    const id = `s${g.nodes.length}`
    g.nodes.push({ id, type, x: 0, y: 0, params })
    for (const [input, src] of Object.entries(from)) if (src) g.links.push({ from: src, to: id, input })
    return id
  }
  const texture = (t: TextureLayer): string => {
    const params: Record<string, unknown> = { scale: t.scale ?? 4 }
    if (t.kind !== 'checker') params.seed = t.seed ?? 1
    if (t.kind === 'wave' || t.kind === 'checker' || t.kind === 'scratches') params.angle = t.angle ?? 0
    if (t.kind === 'noise') params.detail = t.detail ?? 4
    if (t.kind === 'voronoi') params.mode = (t.detail ?? 0) >= 0.5 ? 'cracks' : 'cells'
    if (t.kind === 'wave') params.distortion = t.detail ?? 0
    if (t.kind === 'brick') params.mortar = t.detail ?? 1
    return add(t.kind, params)
  }
  let color: string | null = null, relief: string | null = null
  const scalar: Record<string, string | null> = { roughness: null, metalness: null }
  for (const t of layers) {
    const tex = texture(t), k = t.strength ?? (t.channel === 'bump' ? 0.5 : 1)
    if (t.channel === 'color') {
      const ramp = add('ramp', { stops: t.colors ?? [{ at: 0, color: base.dark }, { at: 1, color: base.light }] }, { fac: tex })
      if (!color && base.painted) color = add(PAINT_NODE)
      color = add('mix', { mode: 'mix', fac: k, a: base.color }, { a: color, b: ramp })
    } else if (t.channel === 'bump') {
      // Each layer adds (value - 0.5) x strength, and the sum may pass 0..1. Only slopes matter, so the 0.5 is left out.
      const part = add('math', { op: 'multiply', b: k, clamp: 'off' }, { a: tex })
      relief = relief ? add('math', { op: 'add', clamp: 'off' }, { a: relief, b: part }) : part
    } else {
      const cur = t.channel === 'roughness' ? base.roughness : base.metalness
      const lo = t.low ?? (t.channel === 'metalness' ? 0 : Math.max(0, cur - 0.25))
      const hi = t.high ?? (t.channel === 'metalness' ? 1 : Math.min(1, cur + 0.25))
      const map = add('map_range', { to_min: lo, to_max: hi }, { value: tex })
      const under: string = scalar[t.channel] ?? add('value', { value: cur })
      scalar[t.channel] = add('mix', { mode: 'mix', fac: k }, { a: under, b: map })
    }
  }
  add('output', { strength: 1 }, { color, roughness: scalar.roughness, metalness: scalar.metalness, bump: relief })
  return g
}

// ── Into a material ──────────────────────────────────────────────────────

/** sRGB to linear, as the graphics card decodes sRGB pictures. */
export const TO_LINEAR = 'vec3 sxToLinear( vec3 c ) { return mix( pow( c * 0.9478672986 + 0.0521327014, vec3( 2.4 ) ), c * 0.0773993808, vec3( lessThanEqual( c, vec3( 0.04045 ) ) ) ); }'

/** three.js's own tangent frame from screen slopes, under our name: its copy is there only with a normal map. */
const FRAME = /* glsl */ `
mat3 sxFrame( vec3 eye, vec3 n, vec2 uv ) {
  vec3 q0 = dFdx( eye ), q1 = dFdy( eye );
  vec2 st0 = dFdx( uv ), st1 = dFdy( uv );
  vec3 q1perp = cross( q1, n ), q0perp = cross( n, q0 );
  vec3 T = q1perp * st0.x + q0perp * st1.x, B = q1perp * st0.y + q0perp * st1.y;
  float det = max( dot( T, T ), dot( B, B ) );
  float scale = det == 0.0 ? 0.0 : inversesqrt( det );
  return mat3( T * scale, B * scale, n );
}`

/** The outputs a live material also reads from a 1024 px picture, and that picture's uniform. */
export interface FarPictures {
  color?: string
  rm?: string
  normal?: string
  emission?: string
}

/**
 * Seen smaller than a 1024 px picture of it, a pattern is read from that
 * picture (uSxFar 1): the graphics card averages finished colours and
 * normals, where the graph can only be asked once a pixel. Averaged heights
 * make grooves too steep, and averaged values make fine patterns too dark.
 * Null when the shader reads too many other pictures already.
 */
export function farPictures(s: LiveShader): FarPictures | null {
  const o = s.outputs
  if (s.inputs.length > 3) return null
  return {
    ...(o.color ? { color: 'uSxFarColor' } : {}), ...(o.roughness || o.metalness || o.clearcoat ? { rm: 'uSxFarRm' } : {}),
    ...(o.relief ? { normal: 'uSxFarNormal' } : {}), ...(o.emission ? { emission: 'uSxFarEmission' } : {})
  }
}

/** Sets sxColorLin and sxEmissionLin, and takes everything else over from the pictures as they get smaller than FAR_PX on screen. */
function farCode(s: LiveShader): { head: string; body: string } {
  const o = s.outputs, far = farPictures(s)
  const body = [
    ...(o.color ? ['vec3 sxColorLin = sxToLinear( sxColor );'] : []), ...(o.emission ? ['vec3 sxEmissionLin = sxToLinear( sxEmission );'] : [])
  ]
  if (!far) return { head: '', body: body.join('\n') }
  body.push(
    'vec2 sxAcross = dFdx( vUv ), sxDown = dFdy( vUv );',
    // Texels of the picture in a pixel, along a side of the same area.
    'float sxFar = uSxFar * smoothstep( 1.0, 2.0, 1024.0 * sqrt( abs( sxAcross.x * sxDown.y - sxAcross.y * sxDown.x ) ) );'
  )
  if (far.color) body.push(`sxColorLin = mix( sxColorLin, texture2D( ${far.color}, vUv ).rgb, sxFar );`)
  if (far.emission) body.push(`sxEmissionLin = mix( sxEmissionLin, texture2D( ${far.emission}, vUv ).rgb, sxFar );`)
  if (far.rm) {
    body.push(`vec3 sxFarRm = texture2D( ${far.rm}, vUv ).rgb;`)
    if (o.roughness) body.push('sxRough = mix( sxRough, sxFarRm.g, sxFar );')
    if (o.metalness) body.push('sxMetal = mix( sxMetal, sxFarRm.b, sxFar );')
    if (o.clearcoat) body.push('sxCoat = mix( sxCoat, sxFarRm.r, sxFar );')
  }
  if (far.normal) body.push(`sxNormal = mix( sxNormal, texture2D( ${far.normal}, vUv ).xyz * 2.0 - 1.0, sxFar );`)
  if (o.opacity) body.push('#ifdef USE_ALPHAMAP\nsxOpacity = mix( sxOpacity, texture2D( alphaMap, vUv ).g, sxFar );\n#endif')
  return { head: ['uniform float uSxFar;', ...Object.values(far).map((n) => `uniform sampler2D ${n};`)].join('\n'), body: body.join('\n') }
}

/**
 * MeshPhysicalMaterial's fragment shader reading a graph instead of pictures,
 * or null when its text isn't what this was written for (a new three.js):
 * the material is baked then. The material needs the USE_UV define.
 */
export function liveFragment(fragment: string, s: LiveShader, glow: boolean): string | null {
  const o = s.outputs, far = farCode(s)
  const after: [string, string][] = [
    ['#include <common>', [TO_LINEAR, far.head, ...(o.relief ? [FRAME] : []), s.glsl].join('\n')],
    // The material's own colour is white where the graph gives one.
    ['#include <map_fragment>', `${o.color ? 'diffuseColor.rgb *= sxColorLin;' : ''}${o.opacity ? '\ndiffuseColor.a *= sxOpacity;' : ''}`]
  ]
  if (o.roughness) after.push(['#include <roughnessmap_fragment>', 'roughnessFactor = sxRough;'])
  if (o.metalness) after.push(['#include <metalnessmap_fragment>', 'metalnessFactor = sxMetal;'])
  if (o.relief) {
    after.push(['#include <normal_fragment_maps>', `{
  mat3 sxT = sxFrame( - vViewPosition, normal, vUv );
  #if defined( DOUBLE_SIDED ) && ! defined( FLAT_SHADED )
    sxT[ 0 ] *= faceDirection;
    sxT[ 1 ] *= faceDirection;
  #endif
  normal = normalize( sxT * sxNormal );
}`])
  }
  if (o.emission) after.push(['#include <emissivemap_fragment>', 'totalEmissiveRadiance *= sxEmissionLin;'])
  else if (o.color && glow) after.push(['#include <emissivemap_fragment>', 'totalEmissiveRadiance *= sxColorLin;'])
  if (o.clearcoat) after.push(['#include <lights_physical_fragment>', '#ifdef USE_CLEARCOAT\n  material.clearcoat = saturate( clearcoat * sxCoat );\n#endif'])
  let out = fragment
  for (const [at, code] of after) {
    if (out.split(at).length !== 2) return null
    out = out.replace(at, () => `${at}\n${code}`)
  }
  // Worked out once, before the first use. The opacity picture is there only for shadows.
  const first = '#include <map_fragment>'
  return out.replace(first, () => `sxEval( vUv );\n${far.body}\n${first}`).replace('#include <alphamap_fragment>', '')
}
