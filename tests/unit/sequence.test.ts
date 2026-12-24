import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SeqError, addClip, addTrack, clipEnd, docTime, emptySequence, framePlan, gainAt, isFill, mixPlan, moveClip, readSequence, removeClip, setClipProps,
  setTrackProps, setTransition, snapMove, snapPoints, snapTo, splitClips, trackClips, trimBounds, trimClip, type DrawItem, type SeqMedia, type Sequence
} from '../../src/renderer/src/motion/sequence'

const near = (a: number, b: number, eps = 1e-3): void => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`)

const video = (id: string, length: number, hasAudio = true): SeqMedia => ({ id, kind: 'video', name: `${id}.webm`, mime: 'video/webm', length, width: 320, height: 180, hasAudio })
const sound = (id: string, length: number): SeqMedia => ({ id, kind: 'audio', name: `${id}.wav`, mime: 'audio/wav', length, width: 0, height: 0, hasAudio: true })
const picture = (id: string): SeqMedia => ({ id, kind: 'image', name: `${id}.png`, mime: 'image/png', length: 0, width: 64, height: 64, hasAudio: false })

/** Two 4 s videos back to back on V1. */
function twoClips(): { s: Sequence; a: string; b: string } {
  let s = emptySequence()
  const r1 = addClip(s, { kind: 'video', media: video('m1', 4) })
  s = r1.seq
  const r2 = addClip(s, { kind: 'video', media: video('m2', 4) })
  return { s: r2.seq, a: r1.clip.id, b: r2.clip.id }
}

const draws = (s: Sequence, t: number): DrawItem[] => framePlan(s, t).flatMap((f) => f.items.filter((i): i is DrawItem => !isFill(i)))

test('clips append on their track and take the whole medium by default', () => {
  const { s, a, b } = twoClips()
  const [c1, c2] = trackClips(s, 'V1')
  assert.equal(c1.id, a)
  assert.equal(c2.id, b)
  assert.equal(c1.start, 0)
  assert.equal(c2.start, 4)
  assert.equal(c2.length, 4)
  // A picture lasts 3 s, a document clip as long as the document's animation.
  const p = addClip(s, { kind: 'image', media: picture('p'), track: 'V1' })
  assert.equal(p.clip.start, 8)
  assert.equal(p.clip.length, 3)
  const d = addClip(p.seq, { kind: 'doc', docLength: 2.5 })
  assert.equal(d.clip.length, 2.5)
  assert.equal(d.clip.start, 11)
})

test('sounds go on audio tracks, pictures on video tracks', () => {
  const s = emptySequence()
  assert.throws(() => addClip(s, { kind: 'audio', media: sound('s', 2), track: 'V1' }), /audio tracks/)
  assert.throws(() => addClip(s, { kind: 'video', media: sound('s', 2) }), /sound/)
  assert.throws(() => addClip(s, { kind: 'audio', media: video('v', 2, false) }), /without sound/)
  const r = addClip(s, { kind: 'audio', media: sound('s', 2) })
  assert.equal(r.clip.track, 'A1')
  // A video's own sound can go on an audio track.
  assert.equal(addClip(s, { kind: 'audio', media: video('v', 2) }).clip.track, 'A1')
})

test('a clip landing on another is refused, inserted or overwrites', () => {
  const { s, a, b } = twoClips()
  assert.throws(() => addClip(s, { kind: 'video', media: video('m3', 2), start: 3 }), (e: Error) => e instanceof SeqError && /Start it at 8 s/.test(e.message))
  // Insert splits the clip under the point and pushes the rest along.
  const ins = addClip(s, { kind: 'video', media: video('m3', 2), start: 3, mode: 'insert' }).seq
  const list = trackClips(ins, 'V1')
  assert.deepEqual(list.map((c) => [c.start, c.length]), [[0, 3], [3, 2], [5, 1], [6, 4]])
  assert.equal(list[2].in, 3, 'the second half of the split clip carries on where the first stopped')
  // Overwrite cuts away what is under the new clip.
  const ow = addClip(s, { kind: 'video', media: video('m3', 2), start: 3, mode: 'overwrite' }).seq
  assert.deepEqual(trackClips(ow, 'V1').map((c) => [c.start, c.length, c.in]), [[0, 3, 0], [3, 2, 0], [5, 3, 1]])
  assert.ok(trackClips(ow, 'V1').some((c) => c.id === a) && trackClips(ow, 'V1').some((c) => c.id === b))
})

test('moving a clip, to another time and another track', () => {
  const { s, b } = twoClips()
  const moved = moveClip(s, b, { start: 6 })
  assert.equal(trackClips(moved, 'V1')[1].start, 6)
  assert.throws(() => moveClip(s, b, { start: 2 }), /on top of/)
  const v2 = addTrack(s, { kind: 'video' })
  assert.equal(v2.track.id, 'V2')
  assert.equal(v2.seq.tracks[0].id, 'V2', 'a new video track goes on top')
  const up = moveClip(v2.seq, b, { track: 'V2', start: 1 })
  assert.equal(trackClips(up, 'V2')[0].start, 1)
  assert.throws(() => moveClip(up, b, { track: 'A1' }), /audio track/)
})

test('trimming moves the in point with the left edge and stops at the source and neighbours', () => {
  const { s, a, b } = twoClips()
  const t = trimClip(s, b, { start: 5 })
  const c = t.clips.find((x) => x.id === b)!
  assert.equal(c.start, 5)
  assert.equal(c.in, 1)
  assert.equal(c.length, 3)
  // The source ends at 4 s: the right edge can't go further than its end.
  assert.throws(() => trimClip(s, b, { end: 9 }), /end of its source at 8 s/)
  // A clip can't grow into its neighbour.
  const long = addClip(addClip(emptySequence(), { kind: 'video', media: video('L', 10), length: 4 }).seq, { kind: 'video', media: video('m2', 4) }).seq
  assert.throws(() => trimClip(long, long.clips[0].id, { end: 4.5 }), /next clip at 4 s/)
  assert.throws(() => trimClip(s, b, { start: -1 }), /must be from 0/)
  assert.throws(() => trimClip(s, b, { start: 3.5 }), /start of its source at 4 s/)
  const second = long.clips[1].id
  const mv = moveClip(trimClip(long, second, { start: 6 }), second, { start: 4 })
  assert.throws(() => trimClip(mv, second, { start: 3.5 }), /clip before it at 4 s/)
  // Trimmed in, the left edge can come back out to the start of the source.
  const back = trimClip(t, b, { start: 4 })
  assert.equal(back.clips.find((x) => x.id === b)!.in, 0)
  const bounds = trimBounds(t, b)
  assert.deepEqual([bounds.minStart, bounds.maxEnd], [4, 8])
  // A clip at speed 2 uses its source twice as fast.
  const fast = setClipProps(removeClip(s, b), a, { speed: 2 })
  assert.equal(fast.clips[0].length, 2)
  assert.throws(() => trimClip(fast, a, { end: 3 }), /end of its source/)
})

test('splitting at the playhead makes two clips that play on without a jump', () => {
  const { s, a } = twoClips()
  const { seq, made } = splitClips(s, 1.5)
  assert.equal(made.length, 1)
  const left = seq.clips.find((c) => c.id === made[0].left)!, right = seq.clips.find((c) => c.id === made[0].right)!
  assert.equal(left.id, a)
  assert.equal(clipEnd(left), 1.5)
  assert.equal(right.start, 1.5)
  assert.equal(right.in, 1.5)
  near(draws(seq, 1.49)[0].src, 1.49)
  near(draws(seq, 1.51)[0].src, 1.51)
  assert.throws(() => splitClips(s, 9), /No clip is under 9 s/)
  // The way out of a split clip stays with its second half.
  const withTr = setTransition(s, { clip: a, kind: 'crossfade', duration: 1 })
  const split = splitClips(withTr, 1).seq
  assert.equal(split.transitions.length, 1)
  assert.notEqual(split.transitions[0].clip, a)
})

test('delete leaves a gap, ripple delete closes it', () => {
  let s = twoClips().s
  s = addClip(s, { kind: 'video', media: video('m3', 2) }).seq
  const mid = trackClips(s, 'V1')[1].id
  assert.deepEqual(trackClips(removeClip(s, mid), 'V1').map((c) => c.start), [0, 8])
  assert.deepEqual(trackClips(removeClip(s, mid, true), 'V1').map((c) => c.start), [0, 4])
  // Unused media go with the last clip that used them.
  assert.equal(Object.keys(removeClip(s, mid).media).length, 2)
})

test('transitions: crossfade, dips and wipes around the cut', () => {
  const { s, a, b } = twoClips()
  const x = setTransition(s, { clip: a, kind: 'crossfade', duration: 1 })
  // Half way through the window both clips show at half strength, added together.
  const mid = draws(x, 4)
  assert.equal(mid.length, 2)
  near(mid[0].alpha, 0.5)
  near(mid[1].alpha, 0.5)
  assert.ok(mid.every((d) => d.add))
  // The outgoing clip plays on past its out point (held at the source's end), the incoming one starts early (held at 0).
  near(draws(x, 3.75)[0].src, 3.75)
  near(draws(x, 3.75)[1].src, 0)
  near(draws(x, 3.75)[1].alpha, 0.25)
  assert.equal(draws(x, 3.4).length, 1, 'before the window only the first clip')
  assert.equal(draws(x, 4.6)[0].clip.id, b)
  // A dip to black: the first clip under rising black, then the second as the black clears.
  const dip = setTransition(s, { clip: a, kind: 'dip-black', duration: 1 })
  const f1 = framePlan(dip, 3.75)[0].items
  assert.equal((f1[0] as DrawItem).clip.id, a)
  assert.deepEqual(f1[1], { fill: '#000000', alpha: 0.5 })
  const f2 = framePlan(dip, 4.25)[0].items
  assert.equal((f2[0] as DrawItem).clip.id, b)
  near((f2[1] as { alpha: number }).alpha, 0.5)
  const white = setTransition(s, { clip: a, kind: 'dip-white', duration: 1 })
  assert.equal((framePlan(white, 4)[0].items[1] as { fill: string }).fill, '#ffffff')
  // A wipe to the left: the second clip comes in from the right edge.
  const wipe = setTransition(s, { clip: a, kind: 'wipe', duration: 2, direction: 'left' })
  const w = draws(wipe, 3.5)
  assert.deepEqual(w[1].rect, [0.75, 0, 1, 1])
  const down = setTransition(s, { clip: a, kind: 'wipe', duration: 2, direction: 'down' })
  assert.deepEqual(draws(down, 4)[1].rect, [0, 0, 1, 0.5])
  // Errors that say how to fix the call.
  assert.throws(() => setTransition(s, { clip: b, kind: 'crossfade' }), /Nothing follows/)
  const apart = moveClip(s, b, { start: 5 })
  assert.throws(() => setTransition(apart, { clip: a, kind: 'crossfade' }), /move .* to 4 s first/)
  assert.throws(() => setTransition(s, { clip: a, kind: 'crossfade', duration: 5 }), /longer than the shorter/)
  // Moving a clip away drops the transition; none removes it.
  assert.equal(moveClip(x, b, { start: 6 }).transitions.length, 0)
  assert.equal(setTransition(x, { clip: a, kind: 'none' }).transitions.length, 0)
  // Trimming the clips shorter shortens the transition with them.
  const short = trimClip(x, b, { end: 4.6 })
  assert.equal(short.transitions[0].duration, 0.6)
})

test('upper video tracks draw over lower ones, hidden tracks not at all', () => {
  let s = twoClips().s
  const v2 = addTrack(s, { kind: 'video' })
  s = addClip(v2.seq, { kind: 'image', media: picture('logo'), track: 'V2', start: 1, length: 2 }).seq
  const plan = framePlan(s, 1.5)
  assert.deepEqual(plan.map((f) => f.track), ['V1', 'V2'])
  assert.deepEqual(framePlan(setTrackProps(s, 'V2', { hidden: true }), 1.5).map((f) => f.track), ['V1'])
  assert.equal(framePlan(s, 20).length, 0, 'a gap shows nothing')
})

test('snapping to clip edges, the playhead and beats', () => {
  const { s, b } = twoClips()
  const pts = snapPoints(s, { exclude: [b], beats: [0.5, 1, 1.5], playhead: 2.2 })
  assert.deepEqual(pts, [0, 0.5, 1, 1.5, 2.2, 4])
  assert.deepEqual(snapTo(4.03, pts, 0.05), { t: 4, snapped: true })
  assert.equal(snapTo(3, pts, 0.05).snapped, false)
  // A 4 s clip dragged to 0.04 snaps its start to 0; dragged to 0.48 its start goes to the beat at 0.5.
  assert.equal(snapMove(0.04, 4, pts, 0.05), 0)
  assert.equal(snapMove(0.48, 4, pts, 0.05), 0.5)
  // Its end snapping wins when nearer: end at 2.18 goes to the playhead at 2.2.
  assert.equal(snapMove(-1.82, 4, pts, 0.05), 0)
  near(snapMove(1.19, 1, pts, 0.05), 1.2)
})

test('the mix plan: volumes, fades, mutes, speed and crossfaded sound', () => {
  let s = emptySequence()
  s = addClip(s, { kind: 'audio', media: sound('music', 10), volume: 0.5, fadeIn: 1, fadeOut: 2 }).seq
  let plan = mixPlan(s)
  assert.equal(plan.length, 1)
  const m = plan[0]
  assert.deepEqual([m.at, m.until, m.offset, m.rate], [0, 10, 0, 1])
  near(gainAt(m, 0), 0)
  near(gainAt(m, 0.5), 0.25)
  near(gainAt(m, 5), 0.5)
  near(gainAt(m, 9), 0.25)
  near(gainAt(m, 10), 0)
  // Track volume multiplies, mutes silence.
  s = setTrackProps(s, 'A1', { volume: 2 })
  near(gainAt(mixPlan(s)[0], 5), 1)
  assert.equal(mixPlan(setTrackProps(s, 'A1', { muted: true })).length, 0)
  assert.equal(mixPlan(setClipProps(s, s.clips[0].id, { muted: true })).length, 0)
  assert.equal(mixPlan(setClipProps(s, s.clips[0].id, { volume: 0 })).length, 0)
  // A trimmed, sped-up clip plays from its in point at its speed.
  const id = s.clips[0].id
  s = trimClip(s, id, { start: 2 })
  s = setClipProps(s, id, { speed: 2, fadeIn: 0, fadeOut: 0 })
  plan = mixPlan(s)
  assert.deepEqual([plan[0].at, plan[0].until, plan[0].offset, plan[0].rate], [2, 6, 2, 2])
  // Videos with sound are heard; their crossfade crosses the sound over the window.
  const two = twoClips()
  const x = setTransition(two.s, { clip: two.a, kind: 'crossfade', duration: 1 })
  plan = mixPlan(x)
  assert.equal(plan.length, 2)
  const [pa, pb] = plan
  // Both sources are used to their ends, so the first can't play past the cut and the second can't start before it.
  assert.equal(pa.until, 4)
  assert.equal(pb.at, 4)
  near(gainAt(pa, 3.75), 0.75)
  // With room on both sides (trimmed sources), the sound overlaps the whole window.
  const tight = trimClip(two.s, two.b, { start: 4.5 })
  const gapless = moveClip(trimClip(tight, two.a, { end: 3.5 }), two.b, { start: 3.5 })
  const crossed = setTransition(gapless, { clip: two.a, kind: 'crossfade', duration: 1 })
  const [qa, qb] = mixPlan(crossed)
  assert.deepEqual([qa.at, qa.until], [0, 4])
  assert.deepEqual([qb.at, qb.until], [3, 7])
  near(qb.offset, 0)
  near(gainAt(qa, 3.5), 0.5)
  near(gainAt(qb, 3.5), 0.5)
  near(gainAt(qa, 3.25) + gainAt(qb, 3.25), 1)
  // A dip fades each sound to the cut instead.
  const dipped = setTransition(gapless, { clip: two.a, kind: 'dip-black', duration: 1 })
  const [da, db] = mixPlan(dipped)
  assert.equal(da.until, 3.5)
  assert.equal(db.at, 3.5)
  near(gainAt(da, 3.25), 0.5)
  near(gainAt(db, 3.75), 0.5)
  // Videos without sound, pictures and the document are silent.
  let quiet = addClip(emptySequence(), { kind: 'video', media: video('mute', 2, false) }).seq
  quiet = addClip(quiet, { kind: 'image', media: picture('p') }).seq
  quiet = addClip(quiet, { kind: 'doc', docLength: 2 }).seq
  assert.equal(mixPlan(quiet).length, 0)
})

test('document clips loop or hold the document animation', () => {
  assert.equal(docTime(1, 5, true), 1)
  assert.equal(docTime(6, 5, true), 1)
  assert.equal(docTime(6, 5, false), 5)
  let s = addClip(emptySequence(), { kind: 'doc', docLength: 5, in: 1, speed: 2 }).seq
  assert.equal(s.clips[0].length, 2)
  near(draws(s, 1)[0].src, 3)
  s = trimClip(s, s.clips[0].id, { end: 10 })
  assert.equal(s.clips[0].length, 10, 'a document clip can run on (its animation loops)')
})

test('a saved sequence reads back, and broken parts are dropped', () => {
  const { s, a } = twoClips()
  const x = setTransition(s, { clip: a, kind: 'wipe', duration: 1, direction: 'up' })
  const back = readSequence(JSON.parse(JSON.stringify(x)))!
  assert.deepEqual(back, x)
  assert.equal(readSequence(null), undefined)
  assert.equal(readSequence({ tracks: 'nope' }), undefined)
  const broken = JSON.parse(JSON.stringify(x))
  broken.clips.push({ id: 'ghost', track: 'V1', kind: 'video', media: 'missing', start: 20, length: 1 })
  broken.clips.push({ id: 'overlap', track: 'V1', kind: 'doc', start: 1, length: 1 })
  broken.transitions.push({ clip: 'nobody', kind: 'crossfade', duration: 1 })
  broken.tracks = broken.tracks.filter((t: { kind: string }) => t.kind === 'video')
  const fixed = readSequence(broken)!
  assert.deepEqual(fixed.clips.map((c) => c.id).sort(), x.clips.map((c) => c.id).sort())
  assert.equal(fixed.transitions.length, 1)
  assert.ok(fixed.tracks.some((t) => t.kind === 'audio'), 'an audio track is put back')
})

test('bad input gets errors that say what to send', () => {
  const s = emptySequence()
  assert.throws(() => addClip(s, { kind: 'video', media: video('v', 2), speed: 50 }), /speed is 0.1/)
  assert.throws(() => addClip(s, { kind: 'video', media: video('v', 2), in: 3 }), /only 2 s long/)
  assert.throws(() => addClip(s, { kind: 'video', media: video('v', 2), length: 3 }), /runs past the end/)
  assert.throws(() => addClip(s, { kind: 'video', media: video('v', 2), track: 'V9' }), /Tracks: V1, A1/)
  assert.throws(() => addClip(s, { kind: 'video', media: video('v', 2), start: 700 }), /from 0 to 600/)
  assert.throws(() => trimClip(s, 'nope', { end: 1 }), /no clips yet/)
})
