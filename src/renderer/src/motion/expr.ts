// Driver expressions: a small, safe maths language for channels whose value is
// computed instead of keyed ("sin(t * 2) * 30", "ch('obj:ab12:x') / 4",
// "value + wiggle(3, 10)"). Parsed once into a closure; nothing is eval'd.
//
//   numbers, + - * / % ^ (power), unary - and !, comparisons, == !=, && ||, a ? b : c
//   t (seconds), frame, fps, duration, value (the channel's keyed or resting value),
//   pi, e, beat and bar (from the audio track's beats: whole beats so far plus how
//   far into the next one), beat_phase (0 to 1 within the beat)
//   functions: sin cos tan asin acos atan atan2 abs sign floor ceil round fract sqrt pow exp log
//   min max clamp lerp smoothstep step mod noise(x) noise(x, seed) wiggle(freq, amp, seed?)
//   ch('channel') another channel of the same layer at the same time

export interface ExprContext {
  t: number
  frame: number
  fps: number
  duration: number
  value: number
  beat: number
  bar: number
  beat_phase: number
  ch(key: string): number
}

export class ExprError extends Error {}

type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'var'; name: string }
  | { k: 'un'; op: string; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'if'; c: Node; a: Node; b: Node }
  | { k: 'call'; name: string; args: Node[] }

type Tok = { t: 'num'; v: number } | { t: 'str'; v: string } | { t: 'id'; v: string } | { t: 'op'; v: string } | { t: 'end' }

const OPS = ['&&', '||', '==', '!=', '<=', '>=', '+', '-', '*', '/', '%', '^', '<', '>', '!', '?', ':', '(', ')', ',']

function lex(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(src.slice(i))
      if (!m) throw new ExprError(`A number is cut short at "${src.slice(i, i + 6)}".`)
      out.push({ t: 'num', v: Number(m[0]) })
      i += m[0].length
      continue
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!
      out.push({ t: 'id', v: m[0] })
      i += m[0].length
      continue
    }
    if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1)
      if (end < 0) throw new ExprError('A quoted name has no closing quote.')
      out.push({ t: 'str', v: src.slice(i + 1, end) })
      i = end + 1
      continue
    }
    const op = OPS.find((o) => src.startsWith(o, i))
    if (!op) throw new ExprError(`"${c}" isn't something an expression can use.`)
    out.push({ t: 'op', v: op })
    i += op.length
  }
  out.push({ t: 'end' })
  return out
}

// Binding powers for the binary operators (higher binds tighter).
const BP: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6, '^': 8 }

function parse(src: string): Node {
  const toks = lex(src)
  let p = 0
  const peek = (): Tok => toks[p]
  const next = (): Tok => toks[p++]
  const expect = (v: string): void => {
    const t = next()
    if (t.t !== 'op' || t.v !== v) throw new ExprError(`Expected "${v}".`)
  }
  const prefix = (): Node => {
    const t = next()
    if (t.t === 'num') return { k: 'num', v: t.v }
    if (t.t === 'str') return { k: 'str', v: t.v }
    if (t.t === 'id') {
      if (peek().t === 'op' && (peek() as { v: string }).v === '(') {
        next()
        const args: Node[] = []
        if (!(peek().t === 'op' && (peek() as { v: string }).v === ')')) {
          for (;;) {
            args.push(expr(0))
            const s = peek()
            if (s.t === 'op' && s.v === ',') {
              next()
              continue
            }
            break
          }
        }
        expect(')')
        return { k: 'call', name: t.v, args }
      }
      return { k: 'var', name: t.v }
    }
    if (t.t === 'op' && t.v === '(') {
      const e = expr(0)
      expect(')')
      return e
    }
    // Unary minus binds tighter than * but looser than ^ (so -2^2 is -4).
    if (t.t === 'op' && (t.v === '-' || t.v === '+' || t.v === '!')) return { k: 'un', op: t.v, a: expr(7) }
    throw new ExprError(t.t === 'end' ? 'The expression ends too soon.' : `Unexpected "${(t as { v: unknown }).v}".`)
  }
  const expr = (min: number): Node => {
    let left = prefix()
    for (;;) {
      const t = peek()
      if (t.t !== 'op') break
      if (t.v === '?' && min <= 0) {
        next()
        const a = expr(0)
        expect(':')
        const b = expr(0)
        left = { k: 'if', c: left, a, b }
        continue
      }
      const bp = BP[t.v]
      if (bp === undefined || bp < min) break
      next()
      // ^ is right-associative.
      const right = expr(t.v === '^' ? bp : bp + 1)
      left = { k: 'bin', op: t.v, a: left, b: right }
    }
    return left
  }
  const out = expr(0)
  if (peek().t !== 'end') throw new ExprError(`Unexpected "${(peek() as { v: unknown }).v}" after the end.`)
  return out
}

/** Smooth 1D value noise in -1..1. */
function noise1(x: number, seed = 0): number {
  const hash = (n: number): number => {
    const s = Math.sin(n * 127.1 + seed * 311.7) * 43758.5453
    return (s - Math.floor(s)) * 2 - 1
  }
  const i = Math.floor(x), f = x - i
  const u = f * f * (3 - 2 * f)
  return hash(i) * (1 - u) + hash(i + 1) * u
}

const FNS: Record<string, { n: [number, number]; f: (...a: number[]) => number }> = {
  sin: { n: [1, 1], f: Math.sin }, cos: { n: [1, 1], f: Math.cos }, tan: { n: [1, 1], f: Math.tan },
  asin: { n: [1, 1], f: Math.asin }, acos: { n: [1, 1], f: Math.acos }, atan: { n: [1, 1], f: Math.atan },
  atan2: { n: [2, 2], f: Math.atan2 }, abs: { n: [1, 1], f: Math.abs }, sign: { n: [1, 1], f: Math.sign },
  floor: { n: [1, 1], f: Math.floor }, ceil: { n: [1, 1], f: Math.ceil }, round: { n: [1, 1], f: Math.round },
  fract: { n: [1, 1], f: (x) => x - Math.floor(x) }, sqrt: { n: [1, 1], f: Math.sqrt }, pow: { n: [2, 2], f: Math.pow },
  exp: { n: [1, 1], f: Math.exp }, log: { n: [1, 1], f: Math.log },
  min: { n: [1, 99], f: (...a) => Math.min(...a) }, max: { n: [1, 99], f: (...a) => Math.max(...a) },
  clamp: { n: [3, 3], f: (x, a, b) => Math.min(Math.max(x, a), b) },
  lerp: { n: [3, 3], f: (a, b, k) => a + (b - a) * k },
  smoothstep: { n: [3, 3], f: (a, b, x) => { const k = Math.min(1, Math.max(0, (x - a) / (b - a || 1))); return k * k * (3 - 2 * k) } },
  step: { n: [2, 2], f: (edge, x) => (x < edge ? 0 : 1) },
  mod: { n: [2, 2], f: (a, b) => (b ? a - b * Math.floor(a / b) : 0) },
  noise: { n: [1, 2], f: (x, s = 0) => noise1(x, s) }
}

const VARS = ['t', 'frame', 'fps', 'duration', 'value', 'beat', 'bar', 'beat_phase', 'pi', 'e']

type Fn = (c: ExprContext) => number

function compileNode(n: Node): Fn {
  switch (n.k) {
    case 'num': {
      const v = n.v
      return () => v
    }
    case 'str':
      throw new ExprError(`A quoted name ("${n.v}") only goes inside ch( ).`)
    case 'var': {
      if (n.name === 'pi') return () => Math.PI
      if (n.name === 'e') return () => Math.E
      if (!VARS.includes(n.name)) throw new ExprError(`"${n.name}" is not known. Use t, frame, value, beat, or a function such as sin( ).`)
      const name = n.name as keyof ExprContext
      return (c) => c[name] as number
    }
    case 'un': {
      const a = compileNode(n.a)
      if (n.op === '-') return (c) => -a(c)
      if (n.op === '!') return (c) => (a(c) ? 0 : 1)
      return a
    }
    case 'bin': {
      const a = compileNode(n.a), b = compileNode(n.b)
      switch (n.op) {
        case '+': return (c) => a(c) + b(c)
        case '-': return (c) => a(c) - b(c)
        case '*': return (c) => a(c) * b(c)
        case '/': return (c) => { const d = b(c); return d ? a(c) / d : 0 }
        case '%': return (c) => { const d = b(c); return d ? a(c) - d * Math.floor(a(c) / d) : 0 }
        case '^': return (c) => Math.pow(a(c), b(c))
        case '<': return (c) => (a(c) < b(c) ? 1 : 0)
        case '>': return (c) => (a(c) > b(c) ? 1 : 0)
        case '<=': return (c) => (a(c) <= b(c) ? 1 : 0)
        case '>=': return (c) => (a(c) >= b(c) ? 1 : 0)
        case '==': return (c) => (Math.abs(a(c) - b(c)) < 1e-9 ? 1 : 0)
        case '!=': return (c) => (Math.abs(a(c) - b(c)) >= 1e-9 ? 1 : 0)
        case '&&': return (c) => (a(c) && b(c) ? 1 : 0)
        default: return (c) => (a(c) || b(c) ? 1 : 0)
      }
    }
    case 'if': {
      const c0 = compileNode(n.c), a = compileNode(n.a), b = compileNode(n.b)
      return (c) => (c0(c) ? a(c) : b(c))
    }
    case 'call': {
      if (n.name === 'ch') {
        const arg = n.args[0]
        if (n.args.length !== 1 || arg.k !== 'str') throw new ExprError('ch( ) takes one quoted channel name, such as ch(\'x\') or ch(\'obj:ab12:rotation_y\').')
        const key = arg.v
        return (c) => c.ch(key)
      }
      if (n.name === 'wiggle') {
        if (n.args.length < 2 || n.args.length > 3) throw new ExprError('wiggle( ) takes a frequency, an amount and an optional seed.')
        const [fq, amp, seed] = n.args.map(compileNode)
        // Two octaves of noise: wanders smoothly, about `freq` times a second.
        return (c) => {
          const f = fq(c), s = seed ? seed(c) : 0
          return amp(c) * (noise1(c.t * f, s) * 0.7 + noise1(c.t * f * 2.1 + 17, s + 3) * 0.3)
        }
      }
      const fn = FNS[n.name]
      if (!fn) throw new ExprError(`There is no function "${n.name}".`)
      if (n.args.length < fn.n[0] || n.args.length > fn.n[1]) throw new ExprError(`${n.name}( ) takes ${fn.n[0] === fn.n[1] ? fn.n[0] : `${fn.n[0]} or more`} value${fn.n[0] === 1 && fn.n[1] === 1 ? '' : 's'}.`)
      const args = n.args.map(compileNode)
      const f = fn.f
      if (args.length === 1) {
        const a = args[0]
        return (c) => f(a(c))
      }
      return (c) => f(...args.map((a) => a(c)))
    }
  }
}

const compiled = new Map<string, Fn | ExprError>()

/** Compiles an expression, or throws ExprError saying what's wrong. */
export function compileExpr(src: string): Fn {
  let fn = compiled.get(src)
  if (!fn) {
    try {
      const body = compileNode(parse(src))
      // A result that isn't a finite number counts as 0, so one bad frame can't break a render.
      fn = (c) => {
        const v = body(c)
        return Number.isFinite(v) ? v : 0
      }
    } catch (e) {
      fn = e instanceof ExprError ? e : new ExprError(String(e))
    }
    if (compiled.size > 2000) compiled.clear()
    compiled.set(src, fn)
  }
  if (fn instanceof ExprError) throw fn
  return fn
}

/** Null when the expression is fine, or what's wrong with it. */
export function checkExpr(src: string): string | null {
  try {
    compileExpr(src)
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}
