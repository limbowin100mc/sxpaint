import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkExpr, compileExpr, type ExprContext } from '../../src/renderer/src/motion/expr'
import {
  beatInfo, channelAt, defaultDocMotion, emptyMotion, newKeyframe, propValue, sampleScene, setDriverHost, type DocMotion
} from '../../src/renderer/src/motion/model'

const near = (a: number, b: number, what: string, tol = 1e-6): void => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)
const ctx = (over: Partial<ExprContext> = {}): ExprContext => ({
  t: 0, frame: 0, fps: 30, duration: 5, value: 0, beat: 0, bar: 0, beat_phase: 0, ch: () => 0, ...over
})
const ev = (src: string, over?: Partial<ExprContext>): number => compileExpr(src)(ctx(over))

test('expressions: arithmetic, precedence and functions', () => {
  near(ev('1 + 2 * 3'), 7, 'precedence')
  near(ev('(1 + 2) * 3'), 9, 'brackets')
  near(ev('2 ^ 3 ^ 2'), 512, 'power is right-associative')
  near(ev('-2 ^ 2'), -4, 'unary minus binds looser than ^')
  near(ev('7 % 3'), 1, 'mod')
  near(ev('-1 % 3'), 2, 'mod wraps positive')
  near(ev('t > 1 ? 10 : 20', { t: 2 }), 10, 'ternary')
  near(ev('t > 1 && t < 3', { t: 2 }), 1, 'and')
  near(ev('!0'), 1, 'not')
  near(ev('sin(pi / 2)'), 1, 'sin')
  near(ev('clamp(5, 0, 3)'), 3, 'clamp')
  near(ev('lerp(10, 20, 0.25)'), 12.5, 'lerp')
  near(ev('max(1, 4, 2)'), 4, 'max')
  near(ev('smoothstep(0, 1, 0.5)'), 0.5, 'smoothstep')
  near(ev('value * 2 + frame', { value: 3, frame: 4 }), 10, 'variables')
  near(ev('1 / 0'), 0, 'division by zero gives 0')
  near(ev('1e2 + .5'), 100.5, 'number forms')
})

test('expressions: noise and wiggle are smooth and repeatable', () => {
  const a = ev('noise(1.3)'), b = ev('noise(1.3)')
  assert.equal(a, b)
  assert.ok(a >= -1 && a <= 1)
  let jump = 0
  for (let i = 0; i < 100; i++) jump = Math.max(jump, Math.abs(ev('wiggle(2, 10)', { t: i / 100 }) - ev('wiggle(2, 10)', { t: (i + 1) / 100 })))
  assert.ok(jump < 1.5, `wiggle moves smoothly: ${jump}`)
  assert.notEqual(ev('wiggle(2, 10, 1)', { t: 0.7 }), ev('wiggle(2, 10, 2)', { t: 0.7 }))
})

test('expressions: helpful errors, nothing evaluated as code', () => {
  assert.match(checkExpr('foo + 1')!, /"foo" is not known/)
  assert.match(checkExpr('sin(1, 2)')!, /takes 1 value/)
  assert.match(checkExpr('bar(1)')!, /no function "bar"/)
  assert.match(checkExpr('1 +')!, /ends too soon/)
  assert.match(checkExpr('ch(x)')!, /quoted channel name/)
  assert.match(checkExpr('window.close()')!, /isn't something|not known/)
  assert.match(checkExpr('constructor')!, /not known/)
  assert.equal(checkExpr("ch('obj:a1:x') * 2"), null)
})

test('drivers: layer properties, other channels, rings stop', () => {
  const doc: DocMotion = defaultDocMotion()
  setDriverHost({ doc: () => doc, rest: () => undefined })
  const m = emptyMotion()
  m.tracks.x = [newKeyframe('a', 0, 0), newKeyframe('b', 2, 100)]
  m.drivers = { rotation: "ch('x') / 2", y: 'value + sin(t * pi) * 10' }
  near(propValue(m, 'rotation', 1), 25, 'rotation reads x halfway (ease-in-out gives 50)')
  near(propValue(m, 'y', 0.5), 10, 'y adds to its resting 0')
  // A ring of channels reading each other stops instead of hanging.
  m.drivers = { x: "ch('y') + 1", y: "ch('x') + 1" }
  assert.ok(Number.isFinite(propValue(m, 'x', 1)))
  // Results clamp to the channel's range.
  m.drivers = { opacity: '5' }
  near(propValue(m, 'opacity', 0), 1, 'opacity clamps to 1')
})

test('drivers: 3D object channels use the object rest value', () => {
  const doc: DocMotion = defaultDocMotion()
  setDriverHost({ doc: () => doc, rest: (_m, key) => (key === 'obj:o1:x' ? 400 : undefined) })
  const m = emptyMotion()
  m.drivers = { 'obj:o1:x': 'value + 50', 'scene:light_direction': 't * 90' }
  const s = sampleScene(m, 2, doc)!
  near(s.objects.o1.x!, 450, 'object x is its rest plus 50')
  near(s.values.light_direction!, 180, 'scene light turns')
  near(channelAt(m, 'obj:o1:x', 0), 450, 'channelAt agrees')
})

test('beats: whole beats and phase from the soundtrack markers', () => {
  const doc: DocMotion = { ...defaultDocMotion(), audio: { asset: 'a', name: 's', offset: 0, gain: 1, length: 4, beats: [0.5, 1, 1.5, 2, 2.5], beatsPerBar: 4 } }
  const b = beatInfo(doc, 1.25)
  near(b.beat, 1.5, 'beat')
  near(b.phase, 0.5, 'phase')
  near(b.bar, 1.5 / 4, 'bar')
  near(beatInfo(doc, 3).beat, 5, 'past the last beat keeps the tempo')
  near(beatInfo(doc, 0.25).beat, -0.5, 'before the first beat counts back')
  setDriverHost({ doc: () => doc, rest: () => undefined })
  const m = emptyMotion()
  m.drivers = { scale: '1 + (1 - beat_phase) * 0.2' }
  near(propValue(m, 'scale', 1), 1.2, 'a pulse on the beat')
  near(propValue(m, 'scale', 1.25), 1.1, 'half way to the next beat')
})
