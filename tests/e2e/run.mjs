// End-to-end tests: builds sxpaint into .test/build, starts a private copy, and
// drives it over the AI bridge. Pictures are compared with tests/golden/*.png.
//
//   npm run test:e2e                     build, then run every check
//   npm run test:e2e -- --no-build       reuse the last build
//   npm run test:e2e -- --update         rewrite the golden images
//   npm run test:e2e -- --only jobs      only checks whose name contains "jobs"
//   npm run test:e2e -- --part 1/3       every third check, from the first (set SXPAINT_TEST_PART
//                                        to a name of its own to run parts side by side)
//
// A window of the test copy opens while the checks run; it closes at the end.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { buildApp, buildMcp, homeDir, launchApp, root, startMcp } from './harness.mjs'
import { difference, isSame, matchGolden, pixels } from './golden.mjs'
import { COLOURS_JS, readMp4, readWebm } from './video-file.mjs'

const sharp = createRequire(join(root, 'package.json'))('sharp')

const args = process.argv.slice(2)
const update = args.includes('--update')
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : ''

const [part, parts] = args.includes('--part') ? args[args.indexOf('--part') + 1].split('/').map(Number) : [1, 1]

const checks = []
const check = (name, fn) => checks.push({ name, fn })
/** Scale 0 keeps the screen's own: with another one the mouse wheel turns further than it is told to. */
const PAGE = { width: 1480, height: 920, deviceScaleFactor: 0, mobile: false }
/** For what outlives the app: `before` runs last in the first launch, `fn` in a second one with the same home folder. */
const restarts = []
const checkAfterRestart = (name, before, fn) => restarts.push({ name, before, fn })

const work = (...p) => join(homeDir, 'work', ...p)
/** Exports, and waits for a file that takes longer than one call may (then the call answers with its job). */
async function exportVideo(app, params) {
  let out = await app.call('export_animation', params)
  while (out.status === 'running') out = await app.call('get_job', { id: out.job, wait_seconds: 60 })
  if (out.error) throw new Error(out.error)
  return out.result ?? out
}
/** Every frame of a WebM as the file holds it: { time, rgb of the middle }. */
async function webmFrames(page, path) {
  const w = readWebm(readFileSync(path)), v = w.blocks.filter((b) => b.track === 1)
  const list = v.map((b) => ({ time: b.time, key: b.key, data: b.data.toString('base64') }))
  return { ...w, frames: await page.evaluate(`(${COLOURS_JS})('vp09.00.10.08', ${JSON.stringify(list)})`) }
}
/** The scene version new files are written with (three/migrate.ts SCENE_VERSION). */
const SCENE_V = 13
const image = async (app, extra = {}) => (await app.call('get_canvas_image', { max_size: 512, background: 'white', ...extra })).data
const golden = async (name, png, limits) => {
  const r = await matchGolden(name, png, { update, ...(limits ? { limits } : {}) })
  if (r.written) return `wrote golden ${name}.png`
  assert.ok(r.pass, `${name} differs from its golden: ${(r.diff.changed * 100).toFixed(2)}% of pixels changed, mean ${r.diff.mean.toFixed(2)} (see .test/actual/${name}.png)`)
  return `matches golden (${(r.diff.changed * 100).toFixed(2)}% changed)`
}
const expectBridgeError = async (promise, pattern) => {
  try {
    await promise
  } catch (err) {
    assert.match(err.message, pattern)
    return err.message
  }
  assert.fail(`expected an error matching ${pattern}`)
}

/**
 * Path-traced pictures carry grain that differs from run to run (the tracer
 * seeds part of its sampling at random), so they are compared as 8 px blocks.
 */
const TRACED = { changed: 0.03, mean: 2, block: 8 }

/** Mean brightness (0-255) of a box of a picture, in fractions of its size. */
async function boxBrightness(png, x0, y0, x1, y1) {
  const { data, width, height } = await pixels(png)
  let sum = 0
  let n = 0
  for (let y = Math.floor(height * y0); y < height * y1; y++) {
    for (let x = Math.floor(width * x0); x < width * x1; x++) {
      const i = (y * width + x) * 4
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
      n++
    }
  }
  return sum / n
}

/** Mean colour of a box of a picture, as [r, g, b]. */
async function boxColour(png, x0, y0, x1, y1) {
  const { data, width, height } = await pixels(png)
  const sum = [0, 0, 0]
  let n = 0
  for (let y = Math.floor(height * y0); y < height * y1; y++) {
    for (let x = Math.floor(width * x0); x < width * x1; x++) {
      const i = (y * width + x) * 4
      if (data[i + 3] < 200) continue
      for (let c = 0; c < 3; c++) sum[c] += data[i + c]
      n++
    }
  }
  return sum.map((v) => v / Math.max(1, n))
}

/** Glass, satin metal and soft plastic side by side, as the path-tracing checks use them. */
async function materialScene(app) {
  await app.call('new_canvas', { width: 768, height: 448, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 190, y: 250, size: 180, color: '#ff5a36', finish: 'soft-plastic', round: 24 })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 390, y: 235, size: 180, color: '#ffffff', finish: 'glass' })
  const can = await app.call('add_3d_object', { shape: 'cylinder', x: 590, y: 250, size: 180, color: '#c9ced6', finish: 'satin-metal', round: 16 })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  return { cube, ball, can }
}

/** Mean brightness (0-255) of the middle of a picture. */
async function brightness(png) {
  const { data, width, height } = await pixels(png)
  let sum = 0
  let n = 0
  for (let y = Math.floor(height * 0.3); y < height * 0.7; y++) {
    for (let x = Math.floor(width * 0.3); x < width * 0.7; x++) {
      const i = (y * width + x) * 4
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
      n++
    }
  }
  return sum / n
}

/** The reference picture: one soft-plastic cube under the Softbox preset. */
async function cubeScene(app) {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 270, size: 220, color: '#ff5a36', finish: 'soft-plastic', round: 24 })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  return cube
}

const METHODS_SRC = readFileSync(join(root, 'src', 'shared', 'protocol.ts'), 'utf8')
const METHODS = [...METHODS_SRC.slice(METHODS_SRC.indexOf('export const METHODS')).split('] as const')[0].matchAll(/'([a-z_0-9]+)'/g)].map((m) => m[1])

// ── Checks ────────────────────────────────────────────────────────────────

check('handshake lists every method', async (app) => {
  const w = await app.waitWelcome()
  assert.ok(w, 'no welcome after hello')
  assert.equal(w.app, 'sxpaint')
  assert.deepEqual([...w.methods].sort(), [...METHODS].sort())
  return `app ${w.version}, ${w.methods.length} methods`
})

check('3D answers are lean unless geometry is asked for', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512 })
  const points = Array.from({ length: 40 }, (_, i) => {
    const a = (i / 40) * Math.PI * 2
    const r = i % 2 ? 80 : 180
    return { x: 256 + Math.cos(a) * r, y: 256 + Math.sin(a) * r }
  })
  const added = await app.call('add_3d_object', { shape: 'doodle', x: 256, y: 256, points, exact: true })
  assert.equal(added.points, undefined, 'add_3d_object echoed the outline')
  assert.ok(added.geometry?.outline_points >= 20, 'no outline point count')
  assert.ok(added.box && added.box.right > added.box.left, 'no box')
  const updated = await app.call('update_3d_object', { id: added.id, color: '#2f6fed' })
  assert.equal(updated.points, undefined)
  const full = await app.call('update_3d_object', { id: added.id, geometry: true })
  assert.ok(Array.isArray(full.points) && full.points.length === added.geometry.outline_points)
  const info = await app.call('get_canvas_info', {})
  assert.equal(info.objects_3d[0].points, undefined)
  const infoFull = await app.call('get_canvas_info', { geometry_3d: true })
  assert.ok(Array.isArray(infoFull.objects_3d[0].points))
  const leanSize = JSON.stringify(updated).length
  const fullSize = JSON.stringify(full).length
  return `answer ${leanSize} chars instead of ${fullSize}`
})

let neutral = null

check('golden: default render (neutral view)', async (app) => {
  await cubeScene(app)
  const info = await app.call('get_canvas_info', {})
  assert.equal(info.render_3d.view, 'neutral')
  assert.equal(info.render_3d.exposure, 0)
  neutral = await image(app)
  return golden('cube-neutral', neutral)
})

check('golden: AgX view', async (app) => {
  await cubeScene(app)
  const set = await app.call('set_3d_render', { view: 'agx' })
  assert.equal(set.view, 'agx')
  const agx = await image(app)
  if (neutral) {
    const d = await difference(neutral, agx)
    assert.ok(d.changed > 0.02, `AgX looks the same as neutral (${(d.changed * 100).toFixed(2)}% changed)`)
  }
  await expectBridgeError(app.call('set_3d_render', { view: 'filmic' }), /view must be one of/)
  // More contrast: what was dark gets darker and what was bright brighter, in the quick render and the high one alike.
  const greys = async (view, quality) => {
    await app.call('set_3d_render', { view, quality })
    return sharp(Buffer.from(await image(app), 'base64')).greyscale().raw().toBuffer()
  }
  for (const quality of ['standard', 'high']) {
    const plain = await greys('agx', quality), more = await greys('agx-contrast', quality)
    const shift = (from, to) => {
      let n = 0, sum = 0
      plain.forEach((v, k) => { if (v >= from && v < to) { n++; sum += more[k] - v } })
      return n > 200 ? sum / n : null
    }
    const dark = shift(20, 90), bright = shift(130, 235)
    assert.ok(dark !== null || bright !== null, `${quality}: the cube has shades to compare`)
    assert.ok(dark === null || dark < -2, `${quality}: darks moved by ${dark}`)
    assert.ok(bright === null || bright > 2, `${quality}: brights moved by ${bright}`)
  }
  return golden('cube-agx', agx)
})

check('golden: standard quality', async (app) => {
  await cubeScene(app)
  await app.call('set_3d_render', { quality: 'standard' })
  return golden('cube-standard', await image(app))
})

check('exposure brightens, and 0 is the default picture', async (app) => {
  await cubeScene(app)
  const base = await image(app)
  await app.call('set_3d_render', { exposure: 1 })
  const bright = await image(app)
  const [b0, b1] = [await brightness(base), await brightness(bright)]
  assert.ok(b1 > b0 + 5, `exposure +1 did not brighten (${b0.toFixed(1)} → ${b1.toFixed(1)})`)
  await app.call('set_3d_render', { exposure: 0 })
  const back = await image(app)
  assert.ok(isSame(await difference(base, back)), 'exposure 0 again differs from the start')
  return `brightness ${b0.toFixed(1)} → ${b1.toFixed(1)}`
})

check('hidden objects are not drawn', async (app) => {
  await cubeScene(app)
  const base = await image(app)
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 410, y: 140, size: 120, color: '#2f6fed', finish: 'gloss' })
  const withBall = await image(app)
  assert.ok(!isSame(await difference(base, withBall)), 'the sphere did not show')
  const hidden = await app.call('update_3d_object', { id: ball.id, visible: false })
  assert.equal(hidden.visible, false)
  const without = await image(app)
  const d = await difference(base, without)
  assert.ok(isSame(d), `hiding the sphere left ${(d.changed * 100).toFixed(2)}% of pixels changed`)
  const info = await app.call('get_canvas_info', {})
  assert.equal(info.objects_3d.find((o) => o.id === ball.id).visible, false)
  const shown = await app.call('update_3d_object', { id: ball.id, visible: true })
  assert.equal(shown.visible, undefined)
  assert.ok(!isSame(await difference(base, await image(app))), 'showing the sphere again did not draw it')
  await app.call('undo', { steps: 2 })
  assert.ok(!isSame(await difference(base, await image(app))), 'undo did not bring the sphere back to shown')
  return 'hide, show and undo work'
})

check('a version 1 file opens and renders the same', async (app) => {
  await cubeScene(app)
  const before = await image(app)
  const path = work('scene.sxp')
  await app.call('save_image', { path })
  const file = JSON.parse(readFileSync(path, 'utf8'))
  const layer = file.layers.find((l) => l.scene)
  assert.equal(layer.scene.version, SCENE_V, `new files should be scene version ${SCENE_V}`)
  // What sxpaint wrote before scene versions moved on: version 1, no view or exposure.
  layer.scene.version = 1
  delete layer.scene.render.view
  delete layer.scene.render.exposure
  const v1 = work('scene-v1.sxp')
  writeFileSync(v1, JSON.stringify(file))
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: v1, discard_unsaved: true })
  const after = await image(app)
  const d = await difference(before, after)
  assert.ok(isSame(d), `the version 1 file renders differently: ${(d.changed * 100).toFixed(2)}% changed`)
  const resaved = work('scene-resaved.sxp')
  await app.call('save_image', { path: resaved })
  assert.equal(JSON.parse(readFileSync(resaved, 'utf8')).layers.find((l) => l.scene).scene.version, SCENE_V)
  return `${(d.changed * 100).toFixed(3)}% changed`
})

check('long exports run as jobs', async (app) => {
  await cubeScene(app)
  await app.call('animate_layer', { loops: [{ type: 'turntable', turns: 1 }] })
  const folder = work('frames')
  const started = await app.call('export_frames', { folder, scale: 0.5, fps: 12, background: true })
  assert.ok(started.job, 'background export did not answer with a job')
  let busy = 'job ended before the busy check'
  if (started.status === 'running') {
    busy = await expectBridgeError(app.call('draw_shapes', { shapes: [{ type: 'circle', cx: 10, cy: 10, r: 5 }] }), /busy with export_frames/)
    const info = await app.call('get_canvas_info', {})
    assert.ok(info.width, 'get_canvas_info should still answer during a job')
  }
  const done = await app.call('get_job', { id: started.job, wait_seconds: 90 })
  assert.equal(done.status, 'done', JSON.stringify(done))
  assert.equal(done.result.frames, 60)
  assert.equal(readdirSync(folder).filter((f) => f.endsWith('.png')).length, 60)

  const again = await app.call('export_frames', { folder: work('frames-cancelled'), scale: 0.5, fps: 60, background: true })
  const cancelled = await app.call('cancel_job', { id: again.job })
  assert.ok(['cancelled', 'done'].includes(cancelled.status), JSON.stringify(cancelled))

  // Short work still answers with its result, as before jobs existed.
  const quick = await app.call('export_frames', { folder: work('frames-quick'), scale: 0.25, fps: 2 })
  assert.equal(quick.frames, 10)
  await app.call('draw_shapes', { shapes: [{ type: 'circle', cx: 10, cy: 10, r: 5 }] })
  await expectBridgeError(app.call('get_job', { id: 'job999' }), /There is no job/)
  return `${done.seconds}s for 60 frames; busy check: ${busy.slice(0, 40)}…; second job ${cancelled.status}`
})

// ── Phase 1: groups, lights, HDRI, camera ─────────────────────────────────

/** A tiny equirectangular Radiance .hdr: a warm bright sky over a dark floor, with one hot sun patch. */
function writeHdr(path, w = 64, h = 32) {
  const head = Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h} +X ${w}\n`, 'ascii')
  const px = Buffer.alloc(w * h * 4)
  const rgbe = (r, g, b) => {
    const m = Math.max(r, g, b)
    if (m < 1e-32) return [0, 0, 0, 0]
    const e = Math.ceil(Math.log2(m) + 1e-9)
    const k = 256 / 2 ** e
    return [Math.min(255, Math.floor(r * k)), Math.min(255, Math.floor(g * k)), Math.min(255, Math.floor(b * k)), e + 128]
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const up = 1 - y / (h - 1)
      let c = up > 0.5 ? [1.6, 1.3, 1.0] : [0.08, 0.07, 0.06]
      if (Math.abs(x - w * 0.3) < 3 && Math.abs(y - h * 0.25) < 2) c = [40, 34, 26]
      px.set(rgbe(...c), (y * w + x) * 4)
    }
  }
  writeFileSync(path, Buffer.concat([head, px]))
}

/** A podium of 40 parts: three tiers, steps, a plaque and studs. */
async function podium(app) {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const ids = []
  const add = async (spec) => ids.push((await app.call('add_3d_object', { finish: 'soft-plastic', rotation: { x: 0, y: 0, z: 0 }, ...spec })).id)
  await add({ shape: 'cube', x: 256, y: 330, width: 130, height: 150, depth: 110, color: '#f2b233', round: 10 })
  await add({ shape: 'cube', x: 146, y: 360, width: 90, height: 90, depth: 100, color: '#c9ccd4', round: 10 })
  await add({ shape: 'cube', x: 366, y: 375, width: 90, height: 60, depth: 100, color: '#c07a45', round: 10 })
  for (let i = 0; i < 37; i++) {
    const row = Math.floor(i / 10), col = i % 10
    await add({ shape: 'sphere', x: 120 + col * 30, y: 425 + row * 14, z: 60, size: 12, color: i % 2 ? '#2f6fed' : '#ff5a36', finish: 'gloss' })
  }
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  return ids
}

check('a 40-part podium groups without moving and tilts as one', async (app) => {
  const ids = await podium(app)
  assert.equal(ids.length, 40)
  const before = await image(app)
  const info0 = await app.call('get_canvas_info', {})
  const g = await app.call('group_3d_objects', { ids, name: 'Podium' })
  assert.equal(g.kind, 'group')
  assert.equal(g.children.length, 40)
  const grouped = await image(app)
  let d = await difference(before, grouped)
  assert.ok(isSame(d), `grouping moved things: ${(d.changed * 100).toFixed(2)}% changed`)
  const tilted = await app.call('update_3d_object', { id: g.id, rotation: { x: 25, y: -30 }, scale: 0.8 })
  assert.equal(tilted.scale, 0.8)
  const tiltImg = await image(app)
  assert.ok(!isSame(await difference(before, tiltImg)), 'tilting the group changed nothing')
  // The parts keep their own coordinates; only the group turned.
  const info1 = await app.call('get_canvas_info', {})
  for (const o of info0.objects_3d) {
    const now = info1.objects_3d.find((x) => x.id === o.id)
    assert.equal(now.parent, g.id)
    assert.deepEqual([now.x, now.y, now.z], [o.x, o.y, o.z])
  }
  // Ungrouping keeps the tilt: each part takes the group's turn into its own.
  const un = await app.call('ungroup_3d', { id: g.id })
  assert.equal(un.children.length, 40)
  d = await difference(tiltImg, await image(app))
  assert.ok(isSame(d), `ungrouping moved things: ${(d.changed * 100).toFixed(2)}% changed`)
  await app.call('undo', { steps: 1 })
  assert.ok(isSame(await difference(tiltImg, await image(app))), 'undoing the ungroup is wrong')
  await app.call('undo', { steps: 1 })
  assert.ok(isSame(await difference(grouped, await image(app))), 'undoing the tilt is wrong')
  return golden('podium-tilted', tiltImg)
})

check('groups nest, hide, re-parent and animate', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const a = await app.call('add_3d_object', { shape: 'cube', x: 180, y: 256, size: 120, color: '#ff5a36' })
  const b = await app.call('add_3d_object', { shape: 'sphere', x: 330, y: 256, size: 120, color: '#2f6fed' })
  const c = await app.call('add_3d_object', { shape: 'torus', x: 256, y: 120, size: 100, color: '#21a366' })
  const base = await image(app)
  const inner = await app.call('group_3d_objects', { ids: [a.id, b.id], name: 'Pair' })
  const outer = await app.call('group_3d_objects', { ids: [inner.id, c.id], name: 'All' })
  assert.equal(outer.children.length, 2)
  const info = await app.call('get_canvas_info', {})
  assert.equal(info.groups_3d.find((x) => x.id === inner.id).parent, outer.id)
  assert.ok(isSame(await difference(base, await image(app))), 'nesting moved things')
  await app.call('update_3d_object', { id: outer.id, rotation: { z: 30 } })
  const turned = await image(app)
  await app.call('update_3d_object', { id: c.id, parent: null })
  assert.ok(isSame(await difference(turned, await image(app))), 'taking an object out of its group moved it')
  await app.call('update_3d_object', { id: inner.id, visible: false })
  const hidden = await image(app)
  assert.ok(!isSame(await difference(turned, hidden)), 'hiding the group drew it anyway')
  await app.call('update_3d_object', { id: inner.id, visible: true })
  await expectBridgeError(app.call('update_3d_object', { id: outer.id, parent: inner.id }), /inside itself/)
  // A group animates like an object.
  await app.call('animate_layer', { keyframes: [
    { object: outer.id, property: 'rotation_y', time: 0, value: 0 },
    { object: outer.id, property: 'rotation_y', time: 1, value: 80 }
  ] })
  const t0 = await image(app, { time: 0 })
  const t1 = await image(app, { time: 1 })
  assert.ok(!isSame(await difference(t0, t1)), 'the group keyframes did nothing')
  return 'nest, re-parent, hide and keyframes work'
})

check('lights: preset None, area and spot lights, HDRI', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 270, size: 240, color: '#e8e8e8', finish: 'soft-plastic' })
  await app.call('set_3d_render', { quality: 'standard' })
  const lit = await app.call('set_3d_lighting', { preset: 'None', shadows: false })
  assert.equal(lit.preset, 'None')
  const dark = await brightness(await image(app, { background: 'transparent' }))
  const left = await app.call('add_3d_light', { kind: 'area', x: 60, y: 120, z: 500, width: 300, height: 300, power: 2, color: '#ffe2c4' })
  assert.equal(left.kind, 'area')
  const one = await brightness(await image(app, { background: 'transparent' }))
  assert.ok(one > dark + 20, `the area light did not light the sphere (${dark.toFixed(1)} → ${one.toFixed(1)})`)
  await app.call('add_3d_light', { kind: 'area', x: 470, y: 380, z: 300, width: 220, height: 220, power: 1, color: '#c4dcff' })
  const hdr = work('studio.hdr')
  writeHdr(hdr)
  const withHdri = await app.call('set_3d_lighting', { hdri: { path: hdr, intensity: 1 } })
  assert.equal(withHdri.hdri.path, hdr)
  await app.call('set_3d_render', { quality: 'high' })
  const studio = await image(app)
  const spot = await app.call('add_3d_light', { kind: 'spot', x: 256, y: 0, z: 400, angle: 30, power: 3 })
  assert.equal(spot.angle, 30)
  assert.ok(!isSame(await difference(studio, await image(app))), 'the spot light changed nothing')
  await app.call('update_3d_light', { id: spot.id, visible: false })
  assert.ok(isSame(await difference(studio, await image(app))), 'a light turned off still shines')
  await app.call('set_3d_lighting', { hdri: { path: hdr, background: true } })
  const bg = await pixels(await image(app, { background: 'transparent' }))
  assert.ok(bg.data[3] > 250, 'the HDRI background did not fill the corner')
  await expectBridgeError(app.call('set_3d_lighting', { hdri: { path: work('missing.hdr') } }), /Couldn't read|isn't an HDR/)
  const info = await app.call('get_canvas_info', {})
  assert.equal(info.lights_3d.length, 3)
  return golden('lights-hdri', studio)
})

check('camera: zoom, pan, lens, roll and reset', async (app) => {
  await cubeScene(app)
  await app.call('set_3d_render', { quality: 'standard' })
  const flat = await image(app)
  const shots = {}
  for (const [name, view] of Object.entries({ zoom: { zoom: 1.6 }, pan: { pan_x: 80 }, lens: { lens: 18 }, roll: { roll: 20 }, orbit: { yaw: 35, pitch: 20 } })) {
    const v = await app.call('set_3d_view', { reset: true, ...view })
    for (const [k, val] of Object.entries(view)) assert.equal(v[k], val)
    shots[name] = await image(app)
    assert.ok(!isSame(await difference(flat, shots[name])), `${name} changed nothing`)
  }
  const back = await app.call('set_3d_view', { reset: true })
  assert.deepEqual(back, { yaw: 0, pitch: 0, zoom: 1, pan_x: 0, pan_y: 0, lens: 48, roll: 0 })
  assert.ok(isSame(await difference(flat, await image(app))), 'reset did not bring back the flat view')
  // Zooming in makes the cube cover more of the picture.
  const cover = async (png) => {
    const { data } = await pixels(png)
    let n = 0
    for (let i = 0; i < data.length; i += 4) if (data[i + 1] < 200) n++
    return n
  }
  assert.ok((await cover(shots.zoom)) > (await cover(flat)) * 1.5, 'zoom 1.6 did not enlarge the cube')
  return 'every camera control moves the picture; reset restores it exactly'
})

check('groups, lights, HDRI and camera survive saving', async (app) => {
  const ids = await podium(app)
  const g = await app.call('group_3d_objects', { ids: ids.slice(0, 3), name: 'Tiers' })
  await app.call('update_3d_object', { id: g.id, rotation: { y: 20 } })
  await app.call('add_3d_light', { kind: 'point', x: 100, y: 100, z: 300, power: 2, color: '#ffd0a0' })
  const hdr = work('studio.hdr')
  writeHdr(hdr)
  await app.call('set_3d_lighting', { hdri: { path: hdr, rotation: 40 } })
  await app.call('set_3d_view', { lens: 30, zoom: 1.1 })
  const before = await image(app)
  const pick = (i) => JSON.stringify({ l: i.lighting_3d, li: i.lights_3d, v: i.view_3d, g: i.groups_3d.map(({ box, ...g }) => g), r: i.render_3d, o: i.objects_3d.slice(0, 4) }, null, 1)
  const infoBefore = pick(await app.call('get_canvas_info', {}))
  const path = work('phase1.sxp')
  await app.call('save_image', { path })
  const scene = JSON.parse(readFileSync(path, 'utf8')).layers.find((l) => l.scene).scene
  assert.equal(scene.version, SCENE_V)
  assert.equal(scene.groups.length, 1)
  assert.equal(scene.lights.length, 1)
  assert.equal(scene.lighting.hdri.rotation, 40)
  assert.equal(scene.view.lens, 30)
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path, discard_unsaved: true })
  // The HDRI loads in the background after opening; nudge the lighting to wait for it.
  await app.call('set_3d_lighting', { hdri: { path: hdr } })
  const after = await image(app)
  const d = await difference(before, after)
  if (!isSame(d)) {
    writeFileSync(join(root, '.test', 'actual', 'reopen-info.txt'), infoBefore + '\n=====\n' + pick(await app.call('get_canvas_info', {})))
    writeFileSync(join(root, '.test', 'actual', 'reopen-before.png'), Buffer.from(before, 'base64'))
    writeFileSync(join(root, '.test', 'actual', 'reopen-after.png'), Buffer.from(after, 'base64'))
  }
  assert.ok(isSame(d), `the reopened file renders differently: ${(d.changed * 100).toFixed(2)}% changed (.test/actual/reopen-*.png)`)
  return `${(d.changed * 100).toFixed(3)}% changed`
})

/** The middle of the coloured (not near-white) pixels of a picture, in its pixels, and how many there are. */
async function inkCentre(png) {
  const { data, width } = await pixels(png)
  let x = 0, y = 0, n = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 1] >= 200) continue
    const p = i / 4
    x += p % width
    y += Math.floor(p / width)
    n++
  }
  return { x: x / Math.max(1, n), y: y / Math.max(1, n), n }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

check('camera objects: add, aim, switch, undo, save, cut on the timeline and export', async (app) => {
  await cubeScene(app)
  await app.call('set_3d_render', { quality: 'standard' })
  const flat = await image(app)
  // A camera starts as the view shown now and is not looked through until asked.
  const side = await app.call('add_3d_camera', { name: 'Side', position: { x: 620, y: 200, z: 520 }, target: { x: 256, y: 270, z: 0 } })
  assert.equal(side.kind, 'camera')
  assert.equal(side.shot, 1)
  assert.equal(side.active, false)
  for (const k of ['x', 'y', 'z']) assert.ok(Math.abs(side.position[k] - { x: 620, y: 200, z: 520 }[k]) < 1, `aimed camera sits where asked: ${JSON.stringify(side.position)}`)
  assert.ok(isSame(await difference(flat, await image(app))), 'adding a camera moved the view')
  const top = await app.call('add_3d_camera', { name: 'Top', pitch: 50, zoom: 1.3, active: true })
  assert.equal(top.shot, 2)
  assert.equal(top.active, true)
  const topShot = await image(app)
  assert.ok(!isSame(await difference(flat, topShot)), 'looking through the top camera changed nothing')
  const switched = await app.call('set_3d_view', { camera: side.id })
  assert.equal(switched.camera, side.id)
  const sideShot = await image(app)
  assert.ok(!isSame(await difference(topShot, sideShot)) && !isSame(await difference(flat, sideShot)), 'the side camera shows its own view')
  // Orbiting while looking through a camera moves that camera, as one undo step.
  await app.call('set_3d_view', { yaw: 10 })
  const info = await app.call('get_canvas_info')
  assert.equal(info.cameras_3d.find((c) => c.id === side.id).yaw, 10)
  assert.ok(!isSame(await difference(sideShot, await image(app))))
  await app.call('undo')
  assert.ok(isSame(await difference(sideShot, await image(app))), 'undo put the camera back')
  await app.call('set_3d_view', { camera: 'none' })
  assert.ok(isSame(await difference(flat, await image(app))), "the layer's own view is untouched by the cameras")
  await app.call('undo')
  assert.ok(isSame(await difference(sideShot, await image(app))), 'undo switched back to the side camera')

  // Saved and opened again.
  const path = work('cameras.sxp')
  await app.call('save_image', { path })
  const saved = JSON.parse(readFileSync(path, 'utf8')).layers.find((l) => l.scene).scene
  assert.equal(saved.cameras.length, 2)
  assert.equal(saved.activeCamera, side.id)
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path, discard_unsaved: true })
  assert.ok(isSame(await difference(sideShot, await image(app))), 'the reopened file looks through the same camera')
  assert.equal((await app.call('get_canvas_info')).cameras_3d.length, 2)

  // Timeline cuts: 0 the layer view, then shot 2, then shot 1; never blended.
  await app.call('set_3d_view', { camera: 'none' })
  await app.call('animate_layer', { keyframes: [{ property: 'camera', time: 0, value: 0 }, { property: 'camera', time: 1, value: 2 }, { property: 'camera', time: 2, value: 1 }] })
  const cut = []
  for (const [t, want, name] of [[0.5, flat, 'layer view'], [1.5, topShot, 'top'], [1.99, topShot, 'top just before the cut'], [2.5, sideShot, 'side']]) {
    const d = await difference(want, await image(app, { time: t }))
    cut.push(`${t}s ${(d.changed * 100).toFixed(2)}%`)
    assert.ok(isSame(d), `at ${t}s the timeline should show the ${name} (${(d.changed * 100).toFixed(2)}% differs)`)
  }
  // Every export follows the cuts.
  const folder = work('camera-frames')
  const frames = await app.call('export_frames', { folder, scale: 0.25, fps: 2 })
  const files = readdirSync(folder).filter((f) => f.endsWith('.png')).sort()
  assert.equal(files.length, frames.frames)
  const frame = (i) => readFileSync(join(folder, files[i])).toString('base64')
  assert.ok(!isSame(await difference(frame(1), frame(3))) && !isSame(await difference(frame(3), frame(5))), 'exported frames cut between cameras')
  const r = await app.call('render_3d', { engine: 'standard', layers: false, folder: work('camera-render') })
  assert.ok(r.outputs.length >= 1)
  return `cuts: ${cut.join(', ')}; ${files.length} frames exported`
})

check('pivot: moves without a jump, turns the object about it, saves and undoes', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 140, color: '#ff5a36', finish: 'soft-plastic', round: 0, rotation: { x: 0, y: 0, z: 0 } })
  await app.call('set_3d_render', { quality: 'standard' })
  await app.call('set_3d_lighting', { preset: 'Softbox', shadows: false })
  const before = await image(app)
  const moved = await app.call('update_3d_object', { id: cube.id, pivot: { x: 326, y: 326, z: 0 } })
  assert.deepEqual(moved.pivot, { x: 326, y: 326, z: 0 })
  assert.equal(moved.x, 256)
  assert.equal(moved.y, 256)
  const still = await difference(before, await image(app))
  assert.ok(isSame(still), `setting the pivot moved the object (${(still.changed * 100).toFixed(2)}%)`)
  // A quarter turn about the corner swings the cube across; about its middle it would look the same.
  const turned = await app.call('update_3d_object', { id: cube.id, rotation: { z: 90 } })
  assert.deepEqual(turned.pivot, { x: 326, y: 326, z: 0 })
  const a = await inkCentre(before), b = await inkCentre(await image(app))
  const swing = Math.hypot(b.x - a.x, b.y - a.y)
  assert.ok(swing > 110 && swing < 200, `turning about the corner should swing the cube about 140 px, not ${swing.toFixed(1)}`)
  // Moving the pivot of a turned object leaves it where it is.
  const turnedShot = await image(app)
  await app.call('update_3d_object', { id: cube.id, pivot: { x: 200, y: 280 } })
  const kept = await difference(turnedShot, await image(app))
  assert.ok(isSame(kept), `moving the pivot of a turned object moved it (${(kept.changed * 100).toFixed(2)}%)`)
  const path = work('pivot.sxp')
  await app.call('save_image', { path })
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path, discard_unsaved: true })
  assert.ok(isSame(await difference(turnedShot, await image(app))), 'the reopened file looks the same')
  assert.deepEqual((await app.call('get_canvas_info')).objects_3d[0].pivot, { x: 200, y: 280, z: 0 })
  await app.call('update_3d_object', { id: cube.id, pivot: null })
  assert.equal((await app.call('get_canvas_info')).objects_3d[0].pivot, undefined, 'null puts the pivot back in the middle')
  assert.ok(isSame(await difference(turnedShot, await image(app))), 'and the object stays put')
  await app.call('undo')
  assert.deepEqual((await app.call('get_canvas_info')).objects_3d[0].pivot, { x: 200, y: 280, z: 0 })

  // A group's pivot moves without moving its parts.
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const l = await app.call('add_3d_object', { shape: 'cube', x: 180, y: 256, size: 90, color: '#3a6fd8', finish: 'matte', round: 0 })
  const rr = await app.call('add_3d_object', { shape: 'sphere', x: 330, y: 256, size: 90, color: '#3a6fd8', finish: 'matte' })
  const g = await app.call('group_3d_objects', { ids: [l.id, rr.id] })
  const groupShot = await image(app)
  const pair0 = await inkCentre(groupShot)
  const gp = await app.call('update_3d_object', { id: g.id, pivot: { x: 180, y: 256, z: 0 } })
  assert.equal(gp.x, 180)
  assert.ok(isSame(await difference(groupShot, await image(app))), 'moving the group pivot moved its parts')
  await app.call('update_3d_object', { id: g.id, rotation: { z: 180 } })
  // Half a turn about the cube's middle swings the sphere through it, to x 30, and the picture with it.
  const page = await app.page()
  const at = await page.evaluate(`window.__sxpaintTest.scene().pivotInScene(${JSON.stringify(rr.id)})`)
  assert.ok(Math.abs(at.x - 30) < 0.01 && Math.abs(at.y - 256) < 0.01, `half a turn about x 180 puts the sphere at x 30, not ${JSON.stringify(at)}`)
  const pair = await inkCentre(await image(app))
  assert.ok(pair.x < pair0.x - 90, `the picture swings left too: ${pair0.x.toFixed(1)} → ${pair.x.toFixed(1)}`)
  return `pivot set with ${(still.changed * 100).toFixed(3)}% change; corner turn swings ${swing.toFixed(0)} px`
})

check('gizmo: arrows move, rings turn and Alt moves the pivot, with a real mouse, one undo step each', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 512, height: 512, background: '#e8e4de' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 150, color: '#6f8fb0', finish: 'soft-plastic', round: 0, rotation: { x: 0, y: 0, z: 0 } })
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'select', selectedId: ${JSON.stringify(cube.id)}, picked: [] }) })()`)
  const gizmo = async () => {
    for (let i = 0; i < 40; i++) {
      const g = await page.evaluate('window.__sxpaintTest.gizmo()')
      if (g) return g
      await sleep(50)
    }
    assert.fail('the gizmo is not shown for the selected object')
  }
  const obj = async () => (await app.call('get_canvas_info')).objects_3d[0]
  const along = (a, b, t) => [a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t]
  let g = await gizmo()

  // The x arrow: grab it near its tip and pull 60 px along it.
  const ax = { x: g.axes.x.x - g.c.x, y: g.axes.x.y - g.c.y }
  const al = Math.hypot(ax.x, ax.y)
  const grab = along(g.c, g.axes.x, 0.75)
  await page.drag(Array.from({ length: 7 }, (_, i) => [grab[0] + (ax.x / al) * i * 10, grab[1] + (ax.y / al) * i * 10]), { screen: true })
  let o = await obj()
  assert.ok(o.x > 290 && Math.abs(o.y - 256) < 0.5 && Math.abs(o.z) < 0.5, `the x arrow moves along x only: ${o.x}, ${o.y}, ${o.z}`)
  const afterX = o.x

  // The y arrow (up the screen): the object rises, x stays.
  g = await gizmo()
  const ay = { x: g.axes.y.x - g.c.x, y: g.axes.y.y - g.c.y }
  const yl = Math.hypot(ay.x, ay.y)
  const grabY = along(g.c, g.axes.y, 0.75)
  await page.drag(Array.from({ length: 6 }, (_, i) => [grabY[0] + (ay.x / yl) * i * 8, grabY[1] + (ay.y / yl) * i * 8]), { screen: true })
  o = await obj()
  assert.ok(o.y < 236 && Math.abs(o.x - afterX) < 0.5, `the y arrow moves up only: ${o.x}, ${o.y}`)

  // The ring facing the viewer: drag 30 degrees clockwise round it.
  g = await gizmo()
  const r0 = Math.hypot(g.rings.z.x - g.c.x, g.rings.z.y - g.c.y), a0 = Math.atan2(g.rings.z.y - g.c.y, g.rings.z.x - g.c.x)
  await page.drag(Array.from({ length: 7 }, (_, i) => { const a = a0 + (i * 5 * Math.PI) / 180; return [g.c.x + Math.cos(a) * r0, g.c.y + Math.sin(a) * r0] }), { screen: true })
  o = await obj()
  assert.ok(o.rotation.z > 22 && o.rotation.z < 38 && Math.abs(o.rotation.x) < 0.5 && Math.abs(o.rotation.y) < 0.5, `a 30 degree clockwise drag turns it about 30 degrees clockwise: ${JSON.stringify(o.rotation)}`)
  const turned = o

  // Alt-drag the pivot dot: the pivot moves, the object does not (x, y, z are its unturned middle,
  // so with a turn they shift with the pivot; the picture is what must stay).
  g = await gizmo()
  const turnedShot = await image(app)
  await page.drag(Array.from({ length: 6 }, (_, i) => [g.c.x + i * 8, g.c.y]), { screen: true, modifiers: ['alt'] })
  o = await obj()
  assert.ok(o.pivot && o.pivot.x > turned.x + 20, `Alt-drag moves the pivot: ${JSON.stringify(o.pivot)}`)
  const still = await difference(turnedShot, await image(app))
  assert.ok(isSame(still), `Alt-dragging the pivot moved the object (${(still.changed * 100).toFixed(2)}%)`)
  const g2 = await gizmo()
  assert.ok(g2.c.x > g.c.x + 25, 'the gizmo follows the pivot')

  // Four drags, four undo steps.
  await app.call('undo')
  o = await obj()
  assert.equal(o.pivot, undefined, 'one undo takes the pivot move away')
  await app.call('undo')
  assert.ok(Math.abs((await obj()).rotation.z) < 0.01, 'the next the turn')
  await app.call('undo')
  assert.ok(Math.abs((await obj()).y - 256) < 0.01, 'the next the rise')
  await app.call('undo')
  assert.ok(Math.abs((await obj()).x - 256) < 0.01, 'and the last the slide')

  // The box handles still work beside the gizmo: the move grip inside the box, clear of the arrows and rings.
  g = await gizmo()
  await page.drag(Array.from({ length: 6 }, (_, i) => [g.c.x - 15 + i * 6, g.c.y + 15 + i * 6]), { screen: true })
  o = await obj()
  assert.ok(o.x > 256 + 5 && o.y > 256 + 5, `a drag inside the box still moves the object freely: ${o.x}, ${o.y}`)
  return `x arrow ${afterX.toFixed(1)}, ring turn ${turned.rotation.z} degrees`
})

check('wheel: zooms the 3D camera over 3D content, Ctrl+wheel zooms the canvas', async (app) => {
  const page = await app.page()
  await cubeScene(app)
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'select' }) })()`)
  const zoom3d = async () => (await app.call('set_3d_view', {})).zoom
  const canvasZoom = () => page.evaluate('window.__sxpaintTest.editor.view.zoom')
  const wheel = async (x, y, deltaY, modifiers = 0) => {
    const p = await page.at(x, y)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY, modifiers })
    await sleep(80)
  }
  const c0 = await canvasZoom()
  await wheel(256, 270, -100)
  const z1 = await zoom3d()
  assert.ok(z1 > 1.05 && z1 < 1.2, `a wheel notch over the cube zooms the 3D camera: ${z1}`)
  assert.equal(await canvasZoom(), c0, 'and leaves the canvas zoom alone')
  await wheel(256, 270, 100)
  assert.ok(Math.abs((await zoom3d()) - 1) < 0.01, 'the opposite notch zooms back out')
  await wheel(256, 270, -100, 2)
  assert.ok((await canvasZoom()) > c0 * 1.05, 'Ctrl+wheel zooms the canvas')
  assert.ok(Math.abs((await zoom3d()) - 1) < 0.01, 'and not the 3D camera')
  await wheel(256, 270, 100, 2)
  await wheel(12, 12, -100)
  assert.ok(Math.abs((await zoom3d()) - 1) < 0.01, 'off the 3D content the wheel scrolls the canvas as before')
  await page.evaluate(`window.__sxpaintTest.ui.getState().setTool('brush')`)
  await wheel(256, 270, -100)
  assert.ok(Math.abs((await zoom3d()) - 1) < 0.01, 'other tools keep the old wheel')
  // Through a camera object the wheel zooms that camera, as one undo step.
  await page.evaluate(`window.__sxpaintTest.ui.getState().setTool('3d')`)
  const cam = await app.call('add_3d_camera', { name: 'Close', active: true })
  const camZoom = async () => (await app.call('get_canvas_info')).cameras_3d.find((c) => c.id === cam.id).zoom
  const steps = []
  // The camera's toast may sit over the cube: it lets the wheel through, but its dismiss button doesn't.
  await page.evaluate(`(() => { const u = window.__sxpaintTest.ui.getState(); for (const t of u.toasts) u.dismissToast(t.id) })()`)
  for (let i = 0; i < 3; i++) {
    await wheel(256, 270, -100)
    steps.push(await camZoom())
  }
  await sleep(500)
  const zc = await camZoom()
  assert.ok(zc > 1.25, `three notches zoom the camera object: ${zc} (after each notch ${steps.join(', ')})`)
  await app.call('undo')
  assert.ok(Math.abs((await app.call('get_canvas_info')).cameras_3d.find((c) => c.id === cam.id).zoom - 1) < 0.01, 'one undo takes the three notches away')
  return `one notch: 3D zoom 1 → ${z1}`
})

check('area lights cast soft shadows in the quick view', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, width: 480, height: 480, depth: 10, z: -120, color: '#e8e8e8', finish: 'matte', round: 0 })
  await app.call('add_3d_object', { shape: 'sphere', x: 220, y: 220, size: 120, z: 40, color: '#e8e8e8', finish: 'matte' })
  await app.call('set_3d_render', { quality: 'standard' })
  await app.call('set_3d_lighting', { preset: 'None', shadows: false })
  const panel = await app.call('add_3d_light', { kind: 'area', x: 60, y: 60, z: 420, width: 160, height: 160, power: 3 })
  assert.equal(panel.shadows, true)
  // The shadow falls down and right of the ball, on the wall behind it.
  const box = [0.5, 0.5, 0.66, 0.66]
  const lit = async () => boxBrightness(await image(app), ...box)
  const shaded = await lit()
  await app.call('update_3d_light', { id: panel.id, shadows: false })
  const open = await lit()
  assert.ok(open > shaded + 12, `the area light's shadow darkens the wall (${open.toFixed(1)} without, ${shaded.toFixed(1)} with)`)
  // A bigger panel gives a softer edge: less contrast across it.
  await app.call('update_3d_light', { id: panel.id, shadows: true })
  // The shadow's right edge crosses the row at y 287 near x 370: count the half-lit pixels across it.
  const edge = async () => {
    const { data, width } = await pixels(await image(app))
    const at = (x) => {
      const i = (287 * width + x) * 4
      return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
    }
    const full = at(500)
    let n = 0
    for (let x = 300; x < 500; x++) if (at(x) > full * 0.15 && at(x) < full * 0.85) n++
    return n
  }
  const small = await edge()
  await app.call('update_3d_light', { id: panel.id, width: 420, height: 420, power: 3 })
  const big = await edge()
  assert.ok(big > small + 3, `a bigger panel gives a wider soft edge (${small} px for 160 px, ${big} px for 420 px)`)
  // The high-quality render moves the shadow over the panel: still a shadow, and the path tracer still renders.
  await app.call('update_3d_light', { id: panel.id, width: 160, height: 160 })
  await app.call('set_3d_render', { quality: 'high' })
  const hq = await lit()
  await app.call('update_3d_light', { id: panel.id, shadows: false })
  const hqOpen = await lit()
  assert.ok(hqOpen > hq + 8, `high quality keeps the area shadow (${hqOpen.toFixed(1)} without, ${hq.toFixed(1)} with)`)
  const traced = await app.call('render_3d', { engine: 'path', samples: 16, layers: false, folder: work('area-path') })
  assert.ok(traced.outputs.length >= 1)
  return `wall ${open.toFixed(1)} → ${shaded.toFixed(1)} under the shadow; soft edge ${small} px for a 160 px panel, ${big} px for 420 px; high quality ${hqOpen.toFixed(1)} → ${hq.toFixed(1)}`
})

// ── Phase 2: modelling ────────────────────────────────────────────────────

const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  '<path fill="#000" d="M50 6 L61 38 L95 38 L67 58 L78 92 L50 71 L22 92 L33 58 L5 38 L39 38 Z"/>' +
  '<path fill="#000" fill-rule="evenodd" d="M50 96 A4 4 0 1 1 50.01 96 Z"/></svg>'

const issuesIn = (o) => (o.modifier_issues ?? []).join('; ')

check('coin: milled edge and engraved SVG logo in 6 calls, all editable', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  // 1. The coin.
  const coin = await app.call('add_3d_object', { shape: 'cylinder', x: 256, y: 256, width: 300, depth: 300, height: 44, color: '#e8b54a', finish: 'satin-metal', round: 4 })
  // 2. The milled edge.
  const edge = await app.call('add_modifier', { id: coin.id, recipe: 'coin-edge', count: 90 })
  assert.equal(edge.created.length, 1, 'coin-edge should make one cutter')
  // 3. The logo, from SVG.
  const logo = await app.call('add_3d_object', { svg: LOGO_SVG, x: 256, y: 256, size: 120 })
  // 4. Engraved into the face.
  const engraved = await app.call('add_modifier', { id: coin.id, recipe: 'engrave', object: logo.id, depth: 6 })
  assert.deepEqual(engraved.modifiers.map((m) => [m.kind, m.operation]), [['boolean', 'difference'], ['boolean', 'difference']])
  assert.equal(engraved.modifier_issues, undefined, `stack issues: ${engraved.modifier_issues}`)
  // 5. Look at it.
  const png = await image(app)
  const note = await golden('coin-milled-engraved', png)
  // Everything stays editable: fewer, deeper grooves change the picture; so does turning the engraving off.
  const cutter = (await app.call('get_canvas_info', {})).objects_3d.find((o) => o.id === edge.created[0])
  assert.equal(cutter.visible, false, 'the edge cutter should be hidden')
  const arr = cutter.modifiers.find((m) => m.kind === 'array')
  await app.call('update_modifier', { id: cutter.id, modifier: arr.id, count: 24 })
  const fewer = await image(app)
  assert.ok(!isSame(await difference(png, fewer)), 'changing the groove count should change the coin')
  await app.call('update_modifier', { id: coin.id, modifier: engraved.modifiers[1].id, enabled: false })
  const plain = await image(app)
  assert.ok(!isSame(await difference(fewer, plain)), 'turning the engraving off should change the coin')
  await app.call('update_modifier', { id: coin.id, modifier: engraved.modifiers[1].id, enabled: true })
  await app.call('update_modifier', { id: cutter.id, modifier: arr.id, count: 90 })
  const back = await image(app)
  assert.ok(isSame(await difference(png, back)), 'putting the settings back should give the same coin')
  // It saves and reopens as the same coin (scene version 4).
  const path = work('coin.sxp')
  await app.call('save_image', { path })
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).layers.find((l) => l.scene).scene.version, SCENE_V)
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path, discard_unsaved: true })
  const reopened = await image(app)
  const d = await difference(png, reopened)
  assert.ok(isSame(d), `the reopened coin differs: ${(d.changed * 100).toFixed(2)}% changed`)
  return `5 calls; ${note}`
})

check('modifiers: array, mirror, solidify, smooth and bevel', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const results = []
  const row = async (spec, mod, label) => {
    const o = await app.call('add_3d_object', spec)
    if (!results.length) await app.call('set_3d_lighting', { preset: 'Softbox' })
    const before = await image(app)
    const r = await app.call('add_modifier', { id: o.id, ...mod })
    assert.equal(r.modifier_issues, undefined, `${label}: ${r.modifier_issues}`)
    const after = await image(app)
    assert.ok(!isSame(await difference(before, after)), `${label} should change the picture`)
    results.push(label)
    return o
  }
  await row({ shape: 'sphere', x: 70, y: 90, size: 60, color: '#4a7dff' }, { kind: 'array', count: 4, offset: { x: 70 } }, 'array')
  await row({ shape: 'cone', x: 80, y: 240, size: 80, color: '#ff8a3d', rotation: { x: 20, z: -90 } }, { kind: 'mirror', axes: ['y'], center: { y: 40 } }, 'mirror')
  await row({ shape: 'gear', x: 380, y: 100, size: 120, color: '#7a8a99', finish: 'satin-metal' }, { kind: 'array', mode: 'radial', count: 3, axis: 'z', center: { x: 0, y: 140 }, angle: 60 }, 'radial array')
  await row({ shape: 'pyramid', x: 120, y: 400, size: 130, color: '#35c27a' }, { kind: 'subdivision', levels: 3 }, 'smooth')
  await row({ shape: 'gem', x: 280, y: 400, size: 130, color: '#ffcf3a' }, { kind: 'bevel', width: 12 }, 'bevel')
  const cup = await row({ shape: 'plane', x: 420, y: 390, size: 140, color: '#e04f7a', rotation: { x: -62, y: 20 } }, { kind: 'solidify', thickness: 14 }, 'solidify')
  const info = (await app.call('get_canvas_info', {})).objects_3d
  for (const o of info) assert.equal(issuesIn(o), '', `${o.name}: ${issuesIn(o)}`)
  const note = await golden('modifiers-grid', await image(app))
  // A boolean with an object that isn't there is refused; a recipe for the wrong shape too.
  await expectBridgeError(app.call('add_modifier', { id: cup.id, kind: 'boolean', object: 'nope' }), /no object or group "nope"/)
  await expectBridgeError(app.call('add_modifier', { id: info[3].id, recipe: 'coin-edge' }), /coin-edge is for round objects/)
  return `${results.join(', ')}; ${note}`
})

check('3D text, SVG and a traced picture', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const text = await app.call('add_3d_object', { text: 'sxpaint', x: 256, y: 110, size: 380, depth: 40, bevel: 3, color: '#ff5a36', finish: 'soft-plastic' })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  assert.equal(text.kind, 'group')
  assert.ok(text.parts >= 7, `expected a part per letter, got ${text.parts}`)
  const svg = await app.call('add_3d_object', { svg: LOGO_SVG, x: 130, y: 330, size: 160, depth: 24, color: '#4a7dff' })
  assert.equal(svg.parts, 2)
  // A ring and a square, traced from a PNG: the ring keeps its hole.
  const png = work('trace.png')
  const sharpReq = (await import('node:module')).createRequire(join(root, 'package.json'))('sharp')
  await sharpReq(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><circle cx="70" cy="100" r="50" fill="none" stroke="#000" stroke-width="22"/><rect x="140" y="70" width="50" height="60" fill="#000"/></svg>')).png().toFile(png)
  const traced = await app.call('add_3d_object', { image: png, x: 380, y: 330, size: 200, depth: 30, color: '#35c27a', name: 'Traced' })
  assert.equal(traced.parts, 2, `expected 2 traced parts, got ${traced.parts}`)
  const parts = (await app.call('get_canvas_info', { geometry_3d: true })).objects_3d.filter((o) => o.parent === traced.id)
  assert.equal(parts.filter((o) => o.holes?.length === 1).length, 1, 'the ring should keep its hole')
  const note = await golden('text-svg-trace', await image(app))
  // A Google font when the network is there.
  let google = 'Google font skipped (offline)'
  try {
    const g = await app.call('add_3d_object', { text: 'Ag', font: 'Poppins', weight: 800, x: 256, y: 470, size: 80 })
    google = `Google font ${g.font}, ${g.parts} parts`
    await app.call('remove_3d_object', { id: g.id })
  } catch (err) {
    if (!/fetch|network|ENOTFOUND|answered/i.test(err.message)) throw err
  }
  return `${text.parts} letters; ${google}; ${note}`
})

check('curves: a shape and a path, reshaped by update', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const leaf = await app.call('add_curve', {
    points: [
      { x: 100, y: 260, out: { x: 60, y: -120 } },
      { x: 260, y: 260, in: { x: -40, y: -110 }, out: { x: -40, y: 110 } }
    ],
    depth: 30,
    bevel: 6,
    color: '#35c27a',
    geometry: true
  })
  assert.equal(leaf.shape, 'doodle')
  assert.equal(leaf.curve.points.length, 2)
  assert.ok(leaf.points.length > 20, 'the outline should follow the curve')
  const wire = await app.call('add_curve', {
    as: 'path',
    points: [{ x: 300, y: 400 }, { x: 380, y: 300, in: { x: -40, y: 40 }, out: { x: 40, y: -40 } }, { x: 460, y: 120 }],
    stroke: 18,
    color: '#4a7dff'
  })
  assert.equal(wire.shape, 'sweep')
  const before = await image(app)
  const moved = await app.call('update_3d_object', { id: wire.id, curve: { points: [{ x: 300, y: 120 }, { x: 460, y: 400 }] } })
  assert.deepEqual(moved.curve.points.map((p) => [Math.round(p.x), Math.round(p.y)]), [[300, 120], [460, 400]])
  const after = await image(app)
  assert.ok(!isSame(await difference(before, after)), 'a new curve should change the picture')
  return 'shape and path'
})

check('path tracing: glass, satin metal and soft plastic', async (app) => {
  await materialScene(app)
  const high = await image(app, { max_size: 768 })
  const set = await app.call('set_3d_render', { quality: 'path', samples: 128 })
  assert.equal(set.quality, 'path')
  assert.equal(set.samples, 128)
  const t0 = Date.now()
  const traced = await image(app, { max_size: 768 })
  const ms = Date.now() - t0
  // The metal reflects the studio: a missing environment leaves it black.
  const metal = await boxBrightness(traced, 0.72, 0.42, 0.82, 0.7)
  assert.ok(metal > 45, `satin metal should reflect its surroundings (brightness ${metal.toFixed(1)})`)
  // Glass shows the white canvas through it, brighter than its edges and not the flat white of a fake.
  const glass = await boxBrightness(traced, 0.47, 0.45, 0.55, 0.6)
  assert.ok(glass > 120, `glass should let the canvas show through (brightness ${glass.toFixed(1)})`)
  assert.ok(!isSame(await difference(high, traced)), 'path tracing should change the picture')
  const plastic = await boxColour(traced, 0.18, 0.45, 0.3, 0.65)
  assert.ok(plastic[0] > plastic[1] + 60, `the plastic cube should stay red (${plastic.map(Math.round)})`)
  const back = await app.call('set_3d_render', { quality: 'high' })
  assert.equal(back.samples, 48, 'leaving path tracing should go back to the high-quality pass count')
  await app.call('set_3d_render', { quality: 'path', samples: 128 })
  return `${ms} ms at 768x448, ${await golden('path-materials', traced, TRACED)}`
})

check('render_3d: gold, silver and bronze from one batch job, with passes as layers', async (app) => {
  const { ball } = await materialScene(app)
  const folder = work('variants')
  const before = (await app.call('get_canvas_info')).layers.length
  const r = await app.call('render_3d', {
    engine: 'path',
    samples: 96,
    passes: ['beauty', 'alpha', `mask:${ball.id}`],
    variants: [
      { name: 'Gold', set: { '*': { preset: 'gold' } } },
      { name: 'Silver', set: { '*': { preset: 'silver' } } },
      { name: 'Bronze', set: { '*': { preset: 'bronze' } } }
    ],
    folder
  })
  assert.equal(r.outputs.length, 9)
  assert.deepEqual(r.outputs.filter((o) => o.pass === 'beauty').map((o) => o.name), ['Gold · beauty', 'Silver · beauty', 'Bronze · beauty'])
  const info = await app.call('get_canvas_info')
  assert.equal(info.layers.length, before + 9)
  const shown = info.layers.filter((l) => r.outputs.some((o) => o.layer_id === l.id) && l.visible).map((l) => l.name)
  assert.deepEqual(shown.sort(), ['Gold · alpha', 'Gold · beauty', `Gold · mask:${ball.id}`].sort(), 'only the first variant starts visible')
  // The 3D layer keeps its own looks.
  assert.ok(info.objects_3d.every((o) => o.finish !== 'polished-metal'), 'variant looks should be put back')
  const file = (name) => readFileSync(join(folder, name)).toString('base64')
  const gold = await boxColour(file('gold-beauty.png'), 0.18, 0.45, 0.3, 0.65)
  const silver = await boxColour(file('silver-beauty.png'), 0.18, 0.45, 0.3, 0.65)
  const bronze = await boxColour(file('bronze-beauty.png'), 0.18, 0.45, 0.3, 0.65)
  assert.ok(gold[0] > gold[2] + 50, `gold should be warm (${gold.map(Math.round)})`)
  assert.ok(Math.abs(silver[0] - silver[2]) < 30, `silver should be neutral (${silver.map(Math.round)})`)
  assert.ok(bronze[0] > bronze[1] + 15 && bronze[0] < gold[0] + 40, `bronze should be a darker warm metal (${bronze.map(Math.round)})`)
  const alpha = file('gold-alpha.png')
  assert.ok((await boxBrightness(alpha, 0.2, 0.5, 0.26, 0.56)) > 250, 'alpha should be white over an object')
  assert.ok((await boxBrightness(alpha, 0.01, 0.01, 0.05, 0.05)) < 5, 'alpha should be black off the objects')
  const mask = file(`gold-mask-${ball.id.toLowerCase()}.png`)
  assert.ok((await boxBrightness(mask, 0.49, 0.5, 0.53, 0.55)) > 200, 'the mask should cover its object')
  // One undo takes every picture away.
  await app.call('undo')
  assert.equal((await app.call('get_canvas_info')).layers.length, before)
  const sheet = await image(app, { max_size: 768 })
  assert.ok(sheet)
  return `${r.seconds} s for 3 variants x 3 passes, ${await golden('variants-gold', file('gold-beauty.png'), TRACED)}`
})

// ── sxpaint's own engine (native/shaders/trace.hlsl) ──────────────────────

/** Whether this computer can run it: elsewhere WebGL traces, and these checks have nothing to look at. */
const ownEngine = (page) => page.evaluate(`window.sxpaint.nativeCall({ op: 'rt_info' }).then((a) => !!a.header.available, () => false)`)

check('own engine: in an evenly white room matte things, metal, gloss and clear glass keep all the light', async (app) => {
  const page = await app.page()
  if (!(await ownEngine(page))) return 'no ray tracing card here'
  await app.call('new_canvas', { width: 200, height: 200, background: '#ffffff' })
  await app.call('add_3d_object', { shape: 'sphere', x: 100, y: 100, size: 160, finish: 'matte' })
  await app.call('set_3d_lighting', { preset: 'None', shadows: false })
  await app.call('add_3d_light', { kind: 'sun', x: 100, y: 100, z: 900, target: { x: 100, y: 100, z: 0 }, power: 0.5, radius: 0.5 })
  const out = []
  try {
    // White things in white light can only look white: anything else is light lost or made up.
    // Only matte ones keep a little less, as the formula for their shading (Disney's, in both engines) has it: 0.963 to 0.984.
    for (const [name, set, least] of [['matte', 'b.specularIntensity = 0; b.roughness = 1', 0.96], ['mirror', 'b.metalness = 1; b.roughness = 0.05', 0.99], ['gloss', 'b.roughness = 0.4', 0.96], ['glass', 'b.transmission = 1; b.thickness = 50; b.roughness = 0', 0.99], ['frosted glass', 'b.transmission = 1; b.thickness = 50; b.roughness = 0.4', 0.98]]) {
      await page.evaluate(`void Object.assign(window.__sxpaintTest.pathProbe, { on: true, light: null, change: (rig) => {
        const e = rig.environment.clone()
        e.source = new e.source.constructor({ data: new Float32Array(64 * 32 * 4).fill(1), width: 64, height: 32 })
        e.type = 1015; e.isDataTexture = true; e.needsUpdate = true
        return { ...rig, room: undefined, environment: e, envIntensity: 1, lights: [], meshes: rig.meshes.map((m) => { const b = new m.material.constructor(); b.color.setScalar(1); ${set}; return { ...m, material: b } }) }
      } })`)
      const r = await app.call('render_3d', { engine: 'path', samples: 512, denoise: false, layers: false, folder: work('white') }, 60000)
      assert.match(r.tracer, /own engine/, `the picture should come from sxpaint's own engine: ${r.tracer}`)
      const mean = await page.evaluate(`(() => { const p = window.__sxpaintTest.pathProbe.light; let n = 0, sum = 0; for (let y = 60; y < 140; y++) for (let x = 60; x < 140; x++) { const i = (y * p.w + x) * 4; sum += (p.data[i] + p.data[i + 1] + p.data[i + 2]) / 3 + 1 - p.data[i + 3]; n++ } return sum / n })()`)
      // What went straight through clear glass is in the coverage: the white room behind shows there.
      assert.ok(mean > least && mean < 1.02, `${name}: ${mean.toFixed(3)} of the light comes back`)
      out.push(`${name} ${mean.toFixed(3)}`)
    }
  } finally {
    await page.evaluate('void Object.assign(window.__sxpaintTest.pathProbe, { on: false, change: null, light: null })')
  }
  return out.join(', ')
})

check('live view: path-traced pictures follow what is being turned, and the sharp one comes right after', async (app) => {
  const page = await app.page()
  if (!(await ownEngine(page))) return 'no ray tracing card here'
  await materialScene(app)
  await app.call('set_3d_render', { quality: 'path', samples: 96 })
  await image(app, { max_size: 256 })
  const turn = (yaw, ms) => page.evaluate(`(async () => {
    const s = window.__sxpaintTest.scene(), before = s.followed.shown, from = s.view.yaw ?? 0, t0 = performance.now(), gaps = []
    let quick = 0, last = t0
    const render = s.render
    s.render = function () { quick++; return render.call(this) }
    try {
      while (performance.now() - t0 < ${ms}) {
        s.setView({ yaw: from + (${yaw} - from) * Math.min(1, (performance.now() - t0) / ${ms}) })
        await new Promise((r) => requestAnimationFrame(r))
        gaps.push(performance.now() - last); last = performance.now()
      }
      s.setView({ yaw: ${yaw} })
      const stop = performance.now()
      while ((s.stale || s.frame) && performance.now() - stop < 20000) await new Promise((r) => setTimeout(r, 10))
      return { shown: s.followed.shown - before, quick, gap: gaps.sort((a, b) => a - b)[gaps.length >> 1], done: performance.now() - stop, stale: s.stale, why: JSON.stringify({ hidden: document.hidden, frame: s.frame, due: s.liveDue, following: !!s.living, refining: !!s.refining, timer: !!s.settleTimer, path: s.path && [s.path.samples, s.path.target, s.path.done, s.path.waiting, s.path.byCore, s.path.native && [s.path.native.samples, s.path.native.read, s.path.native.done]], core: await Promise.race([window.sxpaint.nativeCall({ op: 'rt_info' }).then((a) => a.header.mb), new Promise((r) => setTimeout(r, 2000, 'no answer'))]), cleaning: !!s.polishing, patterns: s.patterns.waiting, raised: s.raised.pending() }) }
    } finally { s.render = render }
  })()`)
  // The first turn may still draw patterns and build filters.
  await turn(0.1, 500)
  const r = await turn(0.5, 2000)
  assert.ok(!r.stale, `the full picture should follow: ${r.why}`)
  assert.ok(r.shown >= 6, `traced pictures should follow the turn (${r.shown} in 2 s)`)
  assert.ok(r.quick <= 1, `no quick previews in between (${r.quick})`)
  assert.ok(r.gap < 50, `the window should stay smooth (${r.gap.toFixed(0)} ms a frame)`)
  // What stands there in the end is the same as a picture that was waited for from the start.
  const after = await image(app, { max_size: 512 })
  await page.evaluate('window.__sxpaintTest.scene().render()')
  const fresh = await image(app, { max_size: 512 })
  const d = await difference(after, fresh)
  assert.ok(d.mean < 1.5, `turned to and drawn afresh should look the same (mean ${d.mean.toFixed(2)})`)
  // A save or an export in the middle of a turn gets the finished picture, not a live one.
  await page.evaluate(`(() => { const s = window.__sxpaintTest.scene(); s.setView({ yaw: 0.3 }); return new Promise((r) => setTimeout(r, 40)) })()`)
  await page.evaluate('window.__sxpaintTest.scene().settled()')
  assert.equal(await page.evaluate('window.__sxpaintTest.scene().stale'), false, 'waiting for it finishes it')
  // A canvas that was replaced is there for undo only: it asks for no pictures, and comes back finished.
  await app.call('set_3d_render', { samples: 97 })
  await page.evaluate('void (window.__was = window.__sxpaintTest.scene())')
  await materialScene(app)
  await app.call('set_3d_render', { quality: 'path', samples: 96 })
  await image(app, { max_size: 256 })
  await new Promise((r) => setTimeout(r, 1200))
  assert.ok(await page.evaluate('window.__was.stale && !window.__was.path'), 'the canvas before should not be traced where nobody sees it')
  for (let i = 0; i < 12 && !(await page.evaluate('window.__sxpaintTest.scene() === window.__was')); i++) await app.call('undo', {})
  assert.ok(await page.evaluate('window.__sxpaintTest.scene() === window.__was'), 'undo brings the canvas back')
  await until(page, '!window.__was.stale')
  return `${r.shown} pictures in 2 s, finished ${Math.round(r.done)} ms after letting go`
})

check('path tracing speed: 1024 px, 256 samples', async (app) => {
  await app.call('new_canvas', { width: 1024, height: 1024, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 512, y: 540, size: 440, color: '#ff5a36', finish: 'soft-plastic', round: 48 })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  // The first render compiles the tracer's shaders for this scene's materials; time the second.
  const first = await app.call('render_3d', { engine: 'path', samples: 256, layers: false })
  await app.call('update_3d_object', { id: cube.id, color: '#2f7cff' })
  const warm = await app.call('render_3d', { engine: 'path', samples: 256, layers: false, folder: work('speed') })
  assert.ok(warm.seconds < 30, `a 1024 px path-traced picture took ${warm.seconds} s`)
  return `${warm.seconds} s (first, with shader compile: ${first.seconds} s); target 5 s`
})

check('render_3d: region, AO, depth and id passes', async (app) => {
  const { cube, ball } = await materialScene(app)
  const r = await app.call('render_3d', { engine: 'path', samples: 64, passes: ['beauty', 'ao', 'depth', 'id', 'shadow'], region: { x: 280, y: 120, w: 220, h: 240 }, layers: false, folder: work('region') })
  assert.equal(r.outputs.length, 5)
  assert.ok(r.outputs.every((o) => !o.layer_id), 'layers: false adds no layers')
  const id = r.outputs.find((o) => o.pass === 'id')
  assert.ok(id.legend[cube.id] && id.legend[ball.id] && id.legend[cube.id] !== id.legend[ball.id], 'each object gets its own id colour')
  const beauty = readFileSync(join(work('region'), 'render-beauty.png')).toString('base64')
  const { data, width } = await pixels(beauty)
  const at = (x, y) => data[(y * width + x) * 4 + 3]
  assert.equal(at(40, 40), 0, 'outside the region stays clear')
  assert.ok(at(390, 235) > 0, 'inside the region is rendered')
  const depth = readFileSync(join(work('region'), 'render-depth.png')).toString('base64')
  assert.ok((await boxBrightness(depth, 0.5, 0.5, 0.52, 0.52)) > 40, 'depth shows the sphere')
  await expectBridgeError(app.call('render_3d', { passes: ['beauty', 'sparkle'] }), /Unknown pass "sparkle"/)
  await expectBridgeError(app.call('render_3d', { variants: [{ name: 'A', set: { nope: { preset: 'gold' } } }] }), /no object or group "nope"/)
  return `${r.seconds} s`
})

check('materials: presets, physical settings, textures and a saved library', async (app) => {
  const cube = await cubeScene(app)
  const a = await app.call('set_material', { ids: [cube.id], preset: 'car-paint', color: '#1d4ed8' })
  assert.equal(a.objects[0].finish, 'gloss')
  assert.equal(a.objects[0].color, '#1d4ed8')
  assert.equal(a.objects[0].material.clearcoat, 1)
  const b = await app.call('set_material', { ids: [cube.id], material: { roughness: 3, sheen: 0.5 } })
  assert.equal(b.objects[0].material.roughness, 1, 'numbers are clamped to their range')
  assert.equal(b.objects[0].material.clearcoat, 1, 'merge keeps the other settings')
  await expectBridgeError(app.call('set_material', { ids: [cube.id], material: { shininess: 1 } }), /no setting "shininess"/)
  await expectBridgeError(app.call('set_material', { ids: [cube.id], preset: 'unobtainium' }), /no material "unobtainium"/)
  const cleared = await app.call('set_material', { ids: [cube.id], material: null })
  assert.equal(cleared.objects[0].material, undefined)
  await app.call('set_material', { ids: [cube.id], preset: 'wood' })
  const wood = await image(app)
  await app.call('undo')
  assert.equal((await app.call('get_canvas_info')).objects_3d[0].material, undefined, 'a material change is one undo step')
  const saved = await app.call('save_material', { name: 'My Blue', finish: 'gloss', color: '#2233ff', material: { clearcoat: 0.6 } })
  assert.equal(saved.saved.id, 'my-blue')
  const lib = await app.call('save_material', { list: true })
  assert.ok(lib.materials.some((m) => m.id === 'my-blue' && !m.built_in))
  assert.ok(lib.materials.filter((m) => m.built_in).length >= 20)
  const mine = await app.call('set_material', { ids: [cube.id], preset: 'my-blue' })
  assert.equal(mine.objects[0].color, '#2233ff')
  assert.equal(mine.objects[0].material.clearcoat, 0.6)
  // A saved picture keeps materials.
  const file = work('materials.sxp')
  await app.call('save_image', { path: file })
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: file, discard_unsaved: true })
  assert.equal((await app.call('get_canvas_info')).objects_3d[0].material.clearcoat, 0.6)
  return await golden('material-wood', wood)
})

/** Two parts with different looks, for model export and import. */
async function modelScene(app) {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 180, y: 270, size: 170, color: '#ff5a36', finish: 'soft-plastic', round: 20 })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 350, y: 250, size: 150, color: '#2f6fd8', finish: 'gloss' })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  return { cube, ball }
}

function findBlender() {
  if (process.env.SXPAINT_BLENDER && existsSync(process.env.SXPAINT_BLENDER)) return process.env.SXPAINT_BLENDER
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map((b) => join(b, 'Blender Foundation'))) {
    if (!existsSync(base)) continue
    for (const d of readdirSync(base).sort().reverse()) {
      const exe = join(base, d, 'blender.exe')
      if (existsSync(exe)) return exe
    }
  }
  return null
}

check('models: GLB, STL, OBJ, PLY, 3MF and USDZ out, and back in', async (app) => {
  const { cube } = await modelScene(app)
  mkdirSync(work('models'), { recursive: true })
  const out = {}
  for (const ext of ['glb', 'stl', 'obj', 'ply', '3mf', 'usdz']) {
    out[ext] = await app.call('export_3d', { path: work('models', `scene.${ext}`) })
    assert.ok(statSync(out[ext].files[0]).size > 200, `${ext} is written`)
    assert.equal(out[ext].objects, 2)
  }
  assert.ok(existsSync(work('models', 'scene.mtl')), 'the OBJ has its MTL')
  assert.equal(out.stl.longest_side, '100 mm', 'prints default to 100 mm')
  const small = await app.call('export_3d', { path: work('models', 'small.glb'), compress: 'meshopt', webp: true })
  assert.ok(small.bytes < out.glb.bytes, `meshopt is smaller (${small.bytes} vs ${out.glb.bytes})`)
  const onlyCube = await app.call('export_3d', { path: work('models', 'cube.glb'), objects: [cube.id] })
  assert.equal(onlyCube.objects, 1)

  // Back in: the GLB keeps both parts, their colours and their places.
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const glb = await app.call('import_3d', { path: work('models', 'scene.glb'), x: 265, y: 260, size: 340 })
  assert.equal(glb.kind, 'group')
  assert.equal(glb.parts, 2)
  let info = await app.call('get_canvas_info')
  const parts = info.objects_3d.filter((o) => o.shape === 'mesh')
  assert.equal(parts.length, 2)
  assert.ok(parts.some((o) => o.color === '#ff5a36') && parts.some((o) => o.color === '#2f6fd8'), `colours survive: ${parts.map((o) => o.color)}`)
  assert.ok(parts.every((o) => o.mesh.triangles > 10))
  await app.call('undo')
  info = await app.call('get_canvas_info')
  assert.equal(info.objects_3d.length, 0, 'an import is one undo step')
  await app.call('redo')
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  const back = await image(app)

  for (const ext of ['stl', 'obj', 'ply', '3mf', 'usdz', 'glb']) {
    const r = await app.call('import_3d', { path: work('models', ext === 'glb' ? 'small.glb' : `scene.${ext}`), x: 100, y: 100, size: 120 })
    assert.ok(r.parts >= 1 && r.triangles > 20, `${ext} imports: ${JSON.stringify(r)}`)
  }
  assert.ok((await app.call('get_canvas_info')).objects_3d.length > 8, 'every format brought its parts')

  // An imported model saves inside the .sxp and opens again.
  const file = work('models.sxp')
  await app.call('save_image', { path: file })
  const tris = (await app.call('get_canvas_info')).objects_3d.map((o) => o.mesh?.triangles ?? 0)
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: file, discard_unsaved: true })
  assert.deepEqual((await app.call('get_canvas_info')).objects_3d.map((o) => o.mesh?.triangles ?? 0), tris, 'meshes come back from the file')
  const g = await golden('import-glb', back)
  return `${g}; ${Object.entries(out).map(([k, v]) => `${k} ${(v.bytes / 1024).toFixed(0)} KB`).join(', ')}; meshopt+webp ${(small.bytes / 1024).toFixed(0)} KB`
})

check('models: normal and roughness pictures survive a GLB round trip', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 270, size: 220, color: '#c9ced6', finish: 'satin-metal', round: 24 })
  await app.call('set_material', { ids: [cube.id], material: { textures: [{ kind: 'brick', channel: 'bump', scale: 3, strength: 0.8 }, { kind: 'scratches', channel: 'roughness', scale: 2, strength: 0.7 }] } })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  const before = await image(app)
  mkdirSync(work('models'), { recursive: true })
  await app.call('export_3d', { path: work('models', 'textured.glb') })
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const r = await app.call('import_3d', { path: work('models', 'textured.glb'), x: 256, y: 270, scale: 100 })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  const info = await app.call('get_canvas_info')
  const part = info.objects_3d.find((o) => o.id === r.id)
  assert.deepEqual(part.mesh.pictures, ['normal', 'roughness-metal'], JSON.stringify(part.mesh))
  const after = await image(app)
  // Saved and opened again, the pictures come back.
  await app.call('save_image', { path: work('textured.sxp') })
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: work('textured.sxp'), discard_unsaved: true })
  assert.deepEqual((await app.call('get_canvas_info')).objects_3d[0].mesh.pictures, ['normal', 'roughness-metal'])
  const d = await difference(Buffer.from(before, 'base64'), Buffer.from(after, 'base64'))
  assert.ok(d.changed < 0.03, `the round trip looks the same (${(d.changed * 100).toFixed(2)}% changed)`)
  return `${(d.changed * 100).toFixed(2)}% changed, mean ${d.mean.toFixed(2)}, finish ${part.finish}`
})

check('Blender: a .blend opens, is restyled, goes back, and renders in Cycles', async (app) => {
  const exe = findBlender()
  if (!exe) return 'skipped: Blender is not installed'
  // A model made in Blender: Suzanne, smoothed, saved as a .blend.
  mkdirSync(work('blender'), { recursive: true })
  const made = work('blender', 'suzanne.blend')
  const r = spawnSync(exe, ['-b', '--factory-startup', '--python-expr', `import bpy\nbpy.ops.wm.read_factory_settings(use_empty=True)\nbpy.ops.mesh.primitive_monkey_add(size=2)\nm=bpy.context.active_object\nm.name='Suzanne'\nmd=m.modifiers.new('s','SUBSURF'); md.levels=1\nbpy.ops.object.modifier_apply(modifier='s')\nbpy.ops.object.shade_smooth()\nbpy.ops.wm.save_as_mainfile(filepath=r'${made}')`], { encoding: 'utf8', timeout: 120000 })
  assert.ok(existsSync(made), `Blender made the test model: ${r.stderr?.slice(-400)}`)
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const t0 = Date.now()
  const monkey = await app.call('import_3d', { path: made, x: 256, y: 250, size: 330 })
  const importMs = Date.now() - t0
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  assert.equal(monkey.kind, 'object')
  assert.match(monkey.via, /^Blender \d/)
  assert.ok(monkey.triangles > 1500, `Suzanne has her triangles: ${monkey.triangles}`)
  await app.call('set_material', { ids: [monkey.id], preset: 'gold' })
  const fewer = await app.call('blender_process', { ids: [(await app.call('get_canvas_info')).objects_3d[0].id], steps: [{ op: 'decimate', ratio: 0.4 }] })
  assert.ok(fewer.triangles < fewer.triangles_before * 0.6, `decimate: ${fewer.triangles_before} to ${fewer.triangles}`)
  const info = await app.call('get_canvas_info')
  assert.equal(info.objects_3d.length, 1, 'the result takes the original\'s place')
  assert.equal(info.objects_3d[0].color, '#f2c25a', 'the gold comes back from Blender')
  // Back to Blender, and Blender reads it.
  const back = await app.call('export_3d', { path: work('blender', 'gold-suzanne.blend') })
  assert.match(back.via, /^Blender/)
  const fbx = await app.call('export_3d', { path: work('blender', 'gold-suzanne.fbx') })
  assert.ok(statSync(fbx.files[0]).size > 1000)
  const reread = await app.call('import_3d', { path: back.files[0], x: 420, y: 420, size: 120 })
  assert.ok(reread.triangles > 500)
  await app.call('undo')
  const t1 = Date.now()
  const shot = await app.call('blender_render', { samples: 24 })
  const renderMs = Date.now() - t1
  const layers = (await app.call('get_canvas_info')).layers
  assert.ok(layers.some((l) => l.id === shot.layerId && /Blender/.test(l.name)), 'the render is on a new layer')
  const png = await image(app, { layer: shot.layerId, background: 'transparent' })
  // Both pictures stay in the work folder, to compare by eye.
  writeFileSync(work('blender', 'cycles.png'), Buffer.from(png, 'base64'))
  writeFileSync(work('blender', 'sxpaint.png'), Buffer.from(await image(app, { layer: (await app.call('get_canvas_info')).layers.find((l) => l.kind === '3d').id, background: 'transparent' }), 'base64'))
  const { data, width, height } = await pixels(png)
  let covered = 0
  for (let y = height * 0.35 | 0; y < height * 0.65; y++) for (let x = width * 0.35 | 0; x < width * 0.65; x++) if (data[(y * width + x) * 4 + 3] > 200) covered++
  assert.ok(covered > (width * height * 0.09) * 0.5, `Blender drew Suzanne in the middle (${covered} px)`)
  return `import ${(importMs / 1000).toFixed(1)} s, decimate ${fewer.triangles_before}→${fewer.triangles}, Cycles 24 spp ${(renderMs / 1000).toFixed(1)} s (${shot.version})`
})

check('assets: the kit, a logo in the slot, saving and placing by name', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const list = await app.call('list_assets')
  for (const n of ['Coin', 'Podium card', 'Gift box', 'Link card', 'Banner holder', 'Social tile']) assert.ok(list.assets.some((a) => a.name === n && a.built_in), `the kit has ${n}`)
  const logo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="#000" d="M50 8 L92 50 L50 92 L8 50 Z M50 30 L30 50 L50 70 L70 50 Z"/></svg>'
  const coin = await app.call('place_asset', { asset: 'coin', material: 'gold', logo, x: 256, y: 256, size: 300 })
  assert.deepEqual(coin.filled, ['logo'])
  let info = await app.call('get_canvas_info')
  assert.ok(info.objects_3d.some((o) => o.name.startsWith('Logo')), 'the logo is in the slot')
  assert.equal(info.objects_3d.find((o) => o.name === 'Coin body').color, '#f2c25a')
  await app.call('undo')
  assert.equal((await app.call('get_canvas_info')).objects_3d.length, 0, 'placing is one undo step')
  await app.call('redo')
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  const pic = await image(app)
  // Save it, and place it again by name with a different material.
  info = await app.call('get_canvas_info')
  const group = info.groups_3d.find((g) => g.name === 'Coin')
  const saved = await app.call('save_asset', { name: 'Test coin', ids: [group.id], tags: ['test'] })
  assert.equal(saved.saved.kind, 'group')
  const again = await app.call('place_asset', { asset: 'Test coin', x: 120, y: 120, size: 100, material: 'silver' })
  assert.ok(again.parts >= 3)
  const tagged = await app.call('list_assets', { tag: 'test' })
  assert.deepEqual(tagged.assets.map((a) => a.name), ['Test coin'])
  await expectBridgeError(app.call('place_asset', { asset: 'no such thing' }), /no asset/)
  await expectBridgeError(app.call('list_assets', { delete: 'Coin' }), /built-in kit/)
  await app.call('list_assets', { delete: 'Test coin' })
  for (const n of ['Podium card', 'Gift box', 'Link card', 'Banner holder', 'Social tile']) await app.call('place_asset', { asset: n, x: 60, y: 450, size: 80 })
  // Thumbnails: drawn for the kit, saved with your own.
  for (const n of ['Gift box', 'Coin']) {
    const t = await app.call('list_assets', { preview: n })
    const { data, width } = await pixels(t.data)
    let solid = 0
    for (let i = 3; i < data.length; i += 4) if (data[i] > 200) solid++
    assert.equal(width, 160)
    assert.ok(solid > data.length / 4 * 0.15, `${n}'s thumbnail shows it (${solid} px)`)
  }
  return await golden('asset-coin', pic)
})

// ── Phase 5: UVs, 3D painting, baking ─────────────────────────────────────

check('paint: a gift box gets worn edges and scuffs, bakes, and survives a GLB round trip', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#efe9e1' })
  const red = '#a3262f'
  const body = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 290, width: 230, height: 150, depth: 200, color: red, finish: 'matte', round: 6 })
  const lid = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 204, width: 244, height: 40, depth: 214, color: red, finish: 'matte', round: 8 })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  await app.call('set_3d_view', { yaw: -32, pitch: 24 })
  const plain = await image(app)
  // Unwrapping: six islands on a box, none overlapping.
  const u = await app.call('unwrap_uv', { id: body.id, texture_size: 1024 })
  assert.equal(u.charts, 6, JSON.stringify(u))
  assert.ok(u.utilization > 0.4, `the islands fill the texture: ${u.utilization}`)
  // Edge wear from the shape, then hand-painted scuffs.
  const wear = { name: 'Worn edges', color: '#cdb08a', roughness: 0.9, height: -0.3, mask: { kind: 'edges', amount: 0.42, sharpness: 0.8, noise: 0.55, noise_scale: 16 } }
  for (const o of [body, lid]) await app.call('paint_3d', { id: o.id, add: [wear] })
  const t0 = Date.now()
  const scuffs = await app.call('paint_3d', { id: body.id, add: [{ name: 'Scuffs', color: '#d6bd96', roughness: 0.85, height: -0.45 }], target: 'Scuffs', brush: 'crayon', size: 12, strokes: [{ points: [[190, 320], [222, 330], [258, 334]] }, { points: [[206, 360], [236, 354]], size: 9 }] })
  const strokeMs = Date.now() - t0
  assert.equal(scuffs.painted.layer, 'Scuffs', JSON.stringify(scuffs.painted))
  assert.ok(scuffs.painted.coverage > 0.001, `the strokes land on the box: ${scuffs.painted.coverage}`)
  assert.ok(scuffs.painted.coverage < 0.2, 'and only where they were drawn')
  const painted = await image(app)
  const worn = await difference(Buffer.from(plain, 'base64'), Buffer.from(painted, 'base64'))
  assert.ok(worn.changed > 0.01, `the wear shows (${(worn.changed * 100).toFixed(2)}% changed)`)
  // Undo takes the strokes away, redo brings them back.
  await app.call('undo')
  assert.ok(!(await app.call('get_canvas_info')).objects_3d.find((o) => o.id === body.id).paint.layers.some((l) => l.name === 'Scuffs'))
  await app.call('redo')
  // Saved and opened again, the paint comes back.
  await app.call('save_image', { path: work('painted.sxp') })
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: work('painted.sxp'), discard_unsaved: true })
  const reopened = await image(app)
  const same = await difference(Buffer.from(painted, 'base64'), Buffer.from(reopened, 'base64'))
  assert.ok(same.changed < 0.01, `the reopened paint looks the same (${(same.changed * 100).toFixed(2)}% changed)`)
  // Baking: the layers become the model's own pictures, and the look stays.
  const ids = (await app.call('get_canvas_info')).objects_3d.map((o) => o.id)
  mkdirSync(work('paint-maps'), { recursive: true })
  const b = await app.call('bake_3d', { id: ids[0], occlusion: true, folder: work('paint-maps'), maps: ['color', 'normal', 'curvature'] })
  assert.deepEqual(b.pictures, ['color', 'roughness-metal', 'normal', 'occlusion'])
  assert.equal(b.files.length, 3)
  for (const f of b.files) assert.ok(statSync(f).size > 2000, `${f} has a picture`)
  await app.call('bake_3d', { id: ids[1], occlusion: true })
  const info = await app.call('get_canvas_info')
  for (const o of info.objects_3d) assert.equal(o.paint.layers.length, 0, 'baked objects have no layers left')
  const baked = await image(app)
  const kept = await difference(Buffer.from(reopened, 'base64'), Buffer.from(baked, 'base64'))
  assert.ok(kept.changed < 0.06, `baking keeps the look (${(kept.changed * 100).toFixed(2)}% changed)`)
  // Out as a textured GLB, and back in with every picture.
  mkdirSync(work('models'), { recursive: true })
  await app.call('export_3d', { path: work('models', 'gift.glb') })
  const glb = readFileSync(work('models', 'gift.glb'))
  const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'))
  for (const m of json.materials) {
    for (const k of ['normalTexture', 'occlusionTexture']) assert.ok(m[k], `the GLB material has ${k}`)
    for (const k of ['baseColorTexture', 'metallicRoughnessTexture']) assert.ok(m.pbrMetallicRoughness[k], `the GLB material has ${k}`)
  }
  await app.call('new_canvas', { width: 512, height: 512, background: '#efe9e1' })
  const back = await app.call('import_3d', { path: work('models', 'gift.glb') })
  assert.equal(back.parts, 2)
  const parts = (await app.call('get_canvas_info')).objects_3d
  for (const p of parts) assert.ok(['color', 'normal', 'occlusion'].every((k) => p.mesh.pictures.includes(k)), JSON.stringify(p.mesh))
  return `${await golden('paint-gift', baked)}; strokes ${strokeMs} ms, ${u.charts} islands, ${(u.utilization * 100).toFixed(0)}% filled`
})

check('edit: a cube is extruded, inset and cut as one undo step each, and multires keeps sculpted detail through cage edits', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#e8e4de' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 280, width: 160, height: 160, depth: 160, color: '#6f8fb0', finish: 'soft-plastic' })
  await app.call('set_3d_view', { yaw: -30, pitch: 22 })
  const before = await image(app)
  const e = await app.call('edit_mesh', { id: cube.id, ops: [{ op: 'select', facing: 'up' }, { op: 'extrude', distance: 60 }, { op: 'inset', thickness: 20 }, { op: 'move', along: 'normal', distance: -15 }] })
  assert.equal(e.faces, 6 + 4 + 4, JSON.stringify(e))
  assert.equal(e.quads, e.faces, 'all quads')
  assert.equal(e.selected.faces, 1, 'the inset face stays picked')
  let o = (await app.call('get_canvas_info')).objects_3d.find((x) => x.id === cube.id)
  assert.equal(o.shape, 'mesh')
  assert.ok(Math.abs(o.height - 220) < 0.5, `taller by the extrusion: ${o.height}`)
  const cut = await app.call('edit_mesh', { id: cube.id, ops: [{ op: 'loop_cut', around: 'y', cuts: 2 }] })
  assert.equal(cut.faces, e.faces + 8, JSON.stringify(cut))
  await app.call('undo')
  assert.equal((await app.call('get_canvas_info')).objects_3d.find((x) => x.id === cube.id).mesh.faces, e.faces, 'undo takes the cut away')
  await app.call('undo')
  o = (await app.call('get_canvas_info')).objects_3d.find((x) => x.id === cube.id)
  assert.equal(o.shape, 'cube', 'and then the edit')
  const back = await difference(Buffer.from(before, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(back.changed < 0.002, `undo looks like the start (${(back.changed * 100).toFixed(2)}%)`)
  await app.call('redo')
  // Multires: sculpt the fine level, move the cage, the detail goes with it.
  const m = await app.call('edit_mesh', { id: cube.id, ops: [{ op: 'multires', levels: 2 }] })
  assert.deepEqual(m.multires, { levels: 2, cage_faces: e.faces })
  assert.equal(m.faces, e.faces * 16)
  const s = await app.call('sculpt_3d', { id: cube.id, brush: 'draw', radius: 30, strength: 1, strokes: [{ points: [[236, 300], [276, 300]] }] })
  assert.equal(s.strokes, 1, JSON.stringify(s))
  assert.equal(s.dynamic_topology, false)
  const sculpted = await image(app)
  const pre = (await app.call('get_canvas_info')).objects_3d.find((x) => x.id === cube.id)
  const moved = await app.call('edit_mesh', { id: cube.id, ops: [{ op: 'select', facing: 'up' }, { op: 'move', by: [0, 30, 0] }] })
  assert.ok(!moved.notes.some((n) => /lost/.test(n)), JSON.stringify(moved.notes))
  assert.equal(moved.multires.levels, 2)
  // The bump is still there: pushing the cage's top up changes the top, not the front.
  const front = await difference(Buffer.from(sculpted, 'base64'), Buffer.from(await image(app), 'base64'))
  const tall = (await app.call('get_canvas_info')).objects_3d.find((x) => x.id === cube.id)
  assert.ok(front.changed > 0.005, `the top moved (${(front.changed * 100).toFixed(2)}%): ${JSON.stringify(moved)} height ${pre.height} → ${tall.height}, mesh ${pre.mesh.vertices}/${tall.mesh.vertices} ${pre.position?.y ?? pre.y} → ${tall.position?.y ?? tall.y}`)
  // Saved and opened, the cage and the levels come back.
  await app.call('save_image', { path: work('multires.sxp') })
  await app.call('open_image', { path: work('multires.sxp'), discard_unsaved: true })
  const again = (await app.call('get_canvas_info')).objects_3d[0]
  assert.equal(again.mesh.faces, e.faces * 16, JSON.stringify(again.mesh))
  const down = await app.call('edit_mesh', { id: again.id, ops: [{ op: 'multires', levels: 1 }, { op: 'apply_multires' }, { op: 'decimate', ratio: 0.5 }] })
  assert.ok(!down.multires && down.faces < e.faces * 4, JSON.stringify(down))
  return `edits ${e.faces} faces, multires ${m.faces}, top moved ${(front.changed * 100).toFixed(2)}%, decimated ${down.faces}`
})

check('sculpt: a soft-toy bear sculpted from a sphere, retopologised and painted', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ece6dc' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 280, width: 230, height: 210, depth: 200, color: '#b98a5e', finish: 'soft-plastic' })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  const plain = await image(app)
  const t0 = Date.now()
  // Ears pulled out of the top with dynamic topology, both at once by symmetry, then puffed round.
  const ears = await app.call('sculpt_3d', { id: ball.id, brush: 'snake_hook', radius: 44, strength: 0.8, detail: 5, strokes: [{ points: [[190, 214], [182, 204], [174, 194], [166, 184], [160, 176]] }] })
  assert.equal(ears.dynamic_topology, true, JSON.stringify(ears))
  await app.call('sculpt_3d', { id: ball.id, brush: 'inflate', radius: 34, strength: 1, detail: 5, strokes: [{ points: [[180, 202], [172, 190], [182, 196], [170, 198], [176, 192]] }] })
  await app.call('sculpt_3d', { id: ball.id, brush: 'smooth', radius: 40, strength: 0.7, strokes: [{ points: [[186, 210], [172, 192], [186, 210]] }] })
  // A muzzle, eye sockets and a smile.
  await app.call('sculpt_3d', { id: ball.id, brush: 'inflate', radius: 48, strength: 0.7, symmetry: 'none', strokes: [{ points: [[240, 312], [272, 312], [256, 300], [256, 324], [244, 316], [268, 316]] }] })
  await app.call('sculpt_3d', { id: ball.id, brush: 'draw', invert: true, radius: 11, strength: 1, strokes: [{ points: [[218, 266], [220, 268], [218, 266]] }] })
  await app.call('sculpt_3d', { id: ball.id, brush: 'crease', radius: 8, strength: 0.6, symmetry: 'none', strokes: [{ points: [[244, 336], [250, 341], [256, 343], [262, 341], [268, 336]] }] })
  const sculptMs = Date.now() - t0
  const sculpted = await image(app)
  const shaped = await difference(Buffer.from(plain, 'base64'), Buffer.from(sculpted, 'base64'))
  assert.ok(shaped.changed > 0.02, `the sculpt shows (${(shaped.changed * 100).toFixed(2)}% changed)`)
  // A clean quad skin over the sculpt, which looks the same.
  const r = await app.call('edit_mesh', { id: ball.id, ops: [{ op: 'retopo', faces: 3000 }] })
  assert.equal(r.quads, r.faces, 'all quads')
  assert.ok(r.faces > 2000 && r.faces < 4200, `about 3000 faces: ${r.faces}`)
  const skin = await difference(Buffer.from(sculpted, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(skin.changed < 0.05, `retopology keeps the shape (${(skin.changed * 100).toFixed(2)}% changed)`)
  // Painted: a lighter muzzle and dark eyes.
  await app.call('paint_3d', { id: ball.id, add: [{ name: 'Muzzle', color: '#ecd9bd', roughness: 0.8 }], target: 'Muzzle', brush: 'round', size: 56, strokes: [{ points: [[238, 318], [274, 318]] }] })
  await app.call('paint_3d', { id: ball.id, add: [{ name: 'Eyes', color: '#2a211c', roughness: 0.55 }], target: 'Eyes', brush: 'round', size: 20, strokes: [{ points: [[218, 266]] }, { points: [[294, 266]] }, { points: [[252, 306], [260, 306]], size: 16 }] })
  const bear = await image(app)
  // Saved and opened, the faces and paint are the same.
  await app.call('save_image', { path: work('bear.sxp') })
  await app.call('open_image', { path: work('bear.sxp'), discard_unsaved: true })
  const reopened = (await app.call('get_canvas_info')).objects_3d[0]
  // Painting keeps the quads; the few whose diagonal is a UV seam become two triangles.
  assert.ok(reopened.mesh.faces >= r.faces && reopened.mesh.faces < r.faces * 1.1, `faces kept through painting: ${r.faces} → ${reopened.mesh.faces}`)
  const same = await difference(Buffer.from(bear, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(same.changed < 0.01, `reopened looks the same (${(same.changed * 100).toFixed(2)}%)`)
  return `${await golden('sculpt-bear', bear)}; sculpt ${sculptMs} ms, ${ears.vertices} points after ears, ${r.faces} quads`
})

check('modes: Sculpt and Edit work with a real mouse in the app', async (app) => {
  const page = await app.page()
  const info = async () => (await app.call('get_canvas_info')).objects_3d[0]
  await app.call('new_canvas', { width: 512, height: 512, background: '#e8e4de' })
  await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 256, width: 240, height: 240, depth: 240, color: '#7fa37a', finish: 'soft-plastic' })
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'sculpt', sculpt: { brush: 'draw', radius: 50, strength: 1, invert: false, symmetry: 'x', detail: 0 } }) })()`)
  const before = await image(app)
  // A stroke across the left cheek: the right one rises too, by symmetry.
  const t0 = Date.now()
  await page.drag(Array.from({ length: 14 }, (_, i) => [176 + i * 3, 220 + i * 4]))
  const strokeMs = Date.now() - t0
  let o = await info()
  assert.equal(o.shape, 'mesh', 'the stroke landed')
  const sculpted = await image(app)
  const d = await difference(Buffer.from(before, 'base64'), Buffer.from(sculpted, 'base64'))
  assert.ok(d.changed > 0.003, `the stroke shows (${(d.changed * 100).toFixed(2)}%)`)
  // Right-drag digs instead; Shift smooths. Each stroke is one undo step.
  await page.drag(Array.from({ length: 8 }, (_, i) => [300 + i * 3, 300]), { button: 'right' })
  await page.drag(Array.from({ length: 8 }, (_, i) => [300 + i * 3, 300]), { modifiers: ['shift'] })
  await app.call('undo')
  await app.call('undo')
  const back = await difference(Buffer.from(sculpted, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(back.changed < 0.001, `two undos take the two strokes away (${(back.changed * 100).toFixed(3)}%)`)
  await app.call('undo')
  assert.equal((await info()).shape, 'sphere', 'and a third the first stroke')

  // Edit mode on a cube: click the front face, drag it up, extrude it from the panel.
  await app.call('new_canvas', { width: 512, height: 512, background: '#e8e4de' })
  await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, width: 160, height: 160, depth: 160, round: 0, color: '#6f8fb0', finish: 'soft-plastic' })
  await page.evaluate(`window.__sxpaintTest.three.getState().set({ mode: 'edit', editPick: 'faces', editFalloff: 0 })`)
  await page.drag([[256, 256], [256, 246], [256, 236], [256, 226], [256, 216]])
  o = await info()
  assert.equal(o.shape, 'mesh')
  // 40 canvas pixels up the screen, at the front face's depth: a little less in the object's own pixels
  // (perspective), partly along z as the default view looks slightly down.
  assert.ok(o.height > 185 && o.height < 202, `the front face went up: height ${o.height}`)
  const dragged = o
  const clicked = await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Extrude'); if (!b) return false; b.click(); return true })()`)
  assert.ok(clicked, 'the Mesh panel shows Extrude in edit mode')
  for (let i = 0; i < 40 && (await info()).mesh.faces !== 10; i++) await new Promise((r) => setTimeout(r, 50))
  o = await info()
  assert.equal(o.mesh.faces, 10, 'extruded the picked face')
  assert.ok(Math.abs(o.depth - dragged.depth - 20) < 1, `20 px out: depth ${dragged.depth} → ${o.depth}`)
  // Shortcuts: A picks all, E extrudes by the Amount, Ctrl+R cuts a loop where the pointer is, X deletes.
  const settled = async (faces) => {
    for (let i = 0; i < 60 && (await info()).mesh.faces !== faces; i++) await new Promise((r) => setTimeout(r, 50))
    return (await info()).mesh.faces
  }
  await page.evaluate(`window.__sxpaintTest.three.getState().set({ editAmount: 10 })`)
  const selected = async () => (await app.call('edit_mesh', { id: o.id, ops: [{ op: 'select' }] })).selected.faces
  await page.key('a')
  for (let i = 0; i < 40 && (await selected()) !== 10; i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(await selected(), 10, 'A picked every face')
  await page.key('a', { modifiers: ['alt'] })
  for (let i = 0; i < 40 && (await selected()) !== 0; i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(await selected(), 0, 'Alt+A picked none')
  await page.click(256, 280)
  await page.key('e')
  assert.equal(await settled(14), 14, 'E extruded the clicked face')
  await app.call('undo')
  assert.equal(await settled(10), 10)
  // Hover over the front face and press Ctrl+R: a loop through it.
  const hover = await page.at(256, 280)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y })
  await page.key('r', { modifiers: ['ctrl'] })
  const cutFaces = await settled(14)
  assert.ok(cutFaces > 10, `Ctrl+R cut a loop (${cutFaces} faces)`)
  // Alt+click picks a ring of faces.
  await page.click(256, 280, { modifiers: ['alt'] })
  const ring = await page.evaluate(`(() => { const t = window.__sxpaintTest, s = t.three.getState(); return s.selectedId })()`)
  assert.ok(ring, 'an object is selected')
  const picked = (await app.call('edit_mesh', { id: o.id, ops: [{ op: 'select' }] })).selected
  assert.ok(picked.faces >= 4 && picked.faces < cutFaces, `Alt+click picked a loop: ${picked.faces} faces`)
  // G Z 30 Enter moves the picked face 30 px toward the viewer; S 2 Enter doubles it; R with the mouse turns it; Esc cancels.
  await page.click(256, 256)
  const d0 = (await info()).depth
  await page.key('g')
  await page.key('z')
  await page.key('3')
  await page.key('0')
  await page.key('Enter', { code: 'Enter' })
  for (let i = 0; i < 40 && Math.abs((await info()).depth - d0 - 30) > 0.5; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(Math.abs((await info()).depth - d0 - 30) < 0.5, `G Z 30 moved the face 30 px out: ${d0} → ${(await info()).depth}`)
  const w0 = (await info()).width
  await page.key('s')
  await page.key('x')
  await page.key('2')
  await page.key('Enter', { code: 'Enter' })
  for (let i = 0; i < 40 && (await info()).width <= w0 + 1; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok((await info()).width > w0 + 20, `S X 2 widened the face: ${w0} → ${(await info()).width}`)
  // R, then the pointer goes a quarter turn round the face, then a click: the face turns.
  const unturned = await image(app)
  const centre = await page.at(256, 256)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: centre.x + 60, y: centre.y })
  await page.key('r')
  for (const t of [0.2, 0.5, 0.8, 1]) {
    const a = (t * Math.PI) / 2
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: centre.x + 60 * Math.cos(a), y: centre.y + 60 * Math.sin(a) })
  }
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: centre.x, y: centre.y + 60, button: 'left', buttons: 1, clickCount: 1 })
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: centre.x, y: centre.y + 60, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise((r) => setTimeout(r, 300))
  const turned = await difference(Buffer.from(unturned, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(turned.changed > 0.01, `R turned the face (${(turned.changed * 100).toFixed(2)}% changed)`)
  // G then Esc leaves it where it was.
  const still = await image(app)
  await page.key('g')
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: centre.x + 80, y: centre.y - 40 })
  await page.key('Escape', { code: 'Escape' })
  const esc = await difference(Buffer.from(still, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(esc.changed < 0.001, `Esc cancelled G (${(esc.changed * 100).toFixed(3)}%)`)
  for (let i = 0; i < 3; i++) await app.call('undo')

  // A, then Ctrl+B rounds every edge by the Amount (three segments).
  await app.call('undo')
  await page.evaluate(`window.__sxpaintTest.three.getState().set({ editAmount: 18 })`)
  await page.key('a')
  for (let i = 0; i < 40 && (await selected()) !== 10; i++) await new Promise((r) => setTimeout(r, 50))
  await page.key('b', { modifiers: ['ctrl'] })
  for (let i = 0; i < 80 && (await info()).mesh.faces <= 10; i++) await new Promise((r) => setTimeout(r, 50))
  const bevelled = (await info()).mesh.faces
  assert.ok(bevelled > 100, `Ctrl+B rounded the edges (${bevelled} faces)`)
  // In Sculpt, letters pick brushes and ] grows the brush.
  await page.evaluate(`window.__sxpaintTest.three.getState().set({ mode: 'sculpt' })`)
  const r0 = await page.evaluate(`window.__sxpaintTest.three.getState().sculpt.radius`)
  await page.key('i')
  await page.key(']')
  const sc = await page.evaluate(`window.__sxpaintTest.three.getState().sculpt`)
  assert.equal(sc.brush, 'inflate')
  assert.ok(sc.radius > r0, `] grew the brush: ${r0} → ${sc.radius}`)
  await page.evaluate(`window.__sxpaintTest.three.getState().set({ mode: 'select' })`)
  return `${await golden('modes-mouse', await image(app))}; a 14-point stroke in ${strokeMs} ms`
})

check('graph editor: keys drag in value and time, handles reshape the easing', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 400, height: 300, background: '#ffffff' })
  await app.call('add_layer', { name: 'Ball' })
  await app.call('draw_shapes', { shapes: [{ type: 'ellipse', x: 40, y: 130, width: 40, height: 40, fill: '#c8553d' }] })
  await app.call('animate_layer', { keyframes: [{ property: 'x', time: 0, value: 0, easing: 'ease-in-out' }, { property: 'x', time: 2, value: 200 }] })
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.motion.openMotion(); t.motion.useMotion.setState({ graph: true, height: 320 }) })()`)
  const keys = () => page.evaluate(`(() => { const t = window.__sxpaintTest, l = t.editor.layers.find((x) => x.id === t.editor.activeId); return l.motion.tracks.x.map((k) => ({ id: k.id, t: k.t, v: k.v, ease: k.ease })) })()`)
  let ks = await keys()
  for (let i = 0; i < 40 && !(await page.centreOf(`circle[data-key="${ks[1].id}"]`)); i++) await new Promise((r) => setTimeout(r, 50))
  const k1 = await page.centreOf(`circle[data-key="${ks[1].id}"]`)
  assert.ok(k1, 'the graph draws the second key')
  // Shift-drag straight up: the value rises, the time stays.
  await page.drag([[k1.x, k1.y], [k1.x + 3, k1.y - 20], [k1.x + 6, k1.y - 40]], { screen: true, modifiers: ['shift'] })
  ks = await keys()
  assert.ok(ks[1].v > 215, `the key went up: ${ks[1].v}`)
  assert.equal(ks[1].t, 2, 'shift kept the time')
  // Click the first key: its segment's handles show; drag the first handle flat and long.
  const k0 = await page.centreOf(`circle[data-key="${ks[0].id}"]`)
  await page.click(k0.x, k0.y, { screen: true })
  for (let i = 0; i < 20 && !(await page.centreOf(`circle[data-key="${ks[0].id}"][data-which="1"]`)); i++) await new Promise((r) => setTimeout(r, 50))
  const h = await page.centreOf(`circle[data-key="${ks[0].id}"][data-which="1"]`)
  assert.ok(h, 'the selected segment shows its handles')
  await page.drag([[h.x, h.y], [h.x + 30, h.y], [h.x + 60, h.y + 2]], { screen: true })
  ks = await keys()
  assert.match(ks[0].ease, /^bezier\(/, `the easing became a custom curve: ${ks[0].ease}`)
  await page.key('z', { modifiers: ['ctrl'] })
  for (let i = 0; i < 20 && (await keys())[0].ease !== 'ease-in-out'; i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal((await keys())[0].ease, 'ease-in-out', 'Ctrl+Z put the easing back')
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.motion.useMotion.setState({ graph: false }); t.motion.closeMotion() })()`)
  return `value ${ks[1].v.toFixed(1)}, ease ${ks[0].ease}`
})

check('drivers: expressions turn a layer, make one object follow another, and save', async (app) => {
  await app.call('new_canvas', { width: 400, height: 300, background: '#ffffff' })
  await app.call('add_layer', { name: 'Bar' })
  await app.call('draw_shapes', { shapes: [{ type: 'rect', x: 150, y: 140, width: 100, height: 20, fill: '#222222' }] })
  await expectBridgeError(app.call('animate_layer', { drivers: [{ property: 'rotation', expression: 'spin(t)' }] }), /no function "spin"/)
  await expectBridgeError(app.call('animate_layer', { drivers: [{ property: 'rotation', expression: "ch('nope')" }] }), /not a channel/)
  const r = await app.call('animate_layer', { drivers: [{ property: 'rotation', expression: 't * 90' }] })
  assert.equal(r.drivers.rotation, 't * 90')
  const f0 = await image(app, { time: 0 })
  const f1 = await image(app, { time: 1 })
  assert.ok(!isSame(await difference(f0, f1)), 'the driver did not turn the bar')
  // 3D: the moon follows the planet's x with an offset and bobs on a sine.
  await app.call('add_layer', { name: 'Sky' })
  await app.call('update_layer', { select: true })
  const planet = await app.call('add_3d_object', { shape: 'sphere', x: 120, y: 150, size: 80, color: '#2f6fed' })
  const moon = await app.call('add_3d_object', { shape: 'sphere', x: 300, y: 150, size: 30, color: '#999999' })
  await app.call('animate_layer', {
    keyframes: [{ object: planet.id, property: 'x', time: 0, value: 100 }, { object: planet.id, property: 'x', time: 2, value: 260 }],
    drivers: [{ object: moon.id, property: 'x', expression: `ch('obj:${planet.id}:x') + 70` }, { object: moon.id, property: 'y', expression: 'value + sin(t * pi) * 30' }]
  })
  const info = await app.call('set_timeline', {})
  const sky = info.animated_layers.find((l) => l.drivers && l.drivers[`obj:${moon.id}:x`])
  assert.ok(sky, 'the 3D drivers are listed')
  const a0 = await image(app, { time: 0 })
  const a2 = await image(app, { time: 2 })
  assert.ok(!isSame(await difference(a0, a2)), 'the moon did not follow')
  // Save and reopen: drivers come back.
  const file = work('drivers.sxp')
  await app.call('save_image', { path: file })
  await app.call('new_canvas', { width: 100, height: 100 })
  await app.call('open_image', { path: file, discard_unsaved: true })
  const back = await app.call('set_timeline', {})
  assert.ok(back.animated_layers.some((l) => l.drivers?.rotation === 't * 90'), 'the 2D driver was lost on save')
  assert.ok(back.animated_layers.some((l) => l.drivers && Object.keys(l.drivers).length === 2), 'the 3D drivers were lost on save')
  assert.ok(isSame(await difference(a2, await image(app, { time: 2 }))), 'the reopened file moves differently')
  return 'rotation, follow and bob drive; drivers survive saving'
})

check('constraints: a head tracks a moving ball, a hat rides along, limits hold, and it all saves', async (app) => {
  await app.call('new_canvas', { width: 512, height: 384, background: '#ffffff' })
  const head = await app.call('add_3d_object', { shape: 'cube', x: 180, y: 200, size: 110, color: '#ff5a36', finish: 'soft-plastic', round: 18 })
  const nose = await app.call('add_3d_object', { shape: 'cone', x: 180, y: 200, z: 70, size: 40, color: '#222222', rotation: { x: 90 } })
  const pair = await app.call('group_3d_objects', { ids: [head.id, nose.id], name: 'Head' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 420, y: 120, z: 60, size: 60, color: '#2f6fed' })
  await app.call('animate_layer', { keyframes: [{ object: ball.id, property: 'x', time: 0, value: 420 }, { object: ball.id, property: 'x', time: 2, value: 60 }] })
  const plain0 = await image(app, { time: 0 })
  await expectBridgeError(app.call('constrain_3d', { id: pair.id, add: [{ kind: 'track_to', target: pair.id }] }), /itself/)
  await expectBridgeError(app.call('constrain_3d', { id: pair.id, add: [{ kind: 'limit_rotation' }] }), /needs min or max/)
  await expectBridgeError(app.call('constrain_3d', { id: pair.id, add: [{ kind: 'copy_location' }] }), /needs a target/)
  const r = await app.call('constrain_3d', { id: pair.id, add: [{ kind: 'track_to', target: ball.id }, { kind: 'limit_rotation', min: { y: -50 }, max: { y: 50 } }] })
  assert.equal(r.constraints.length, 2)
  const aimed0 = await image(app, { time: 0 })
  const aimed2 = await image(app, { time: 2 })
  assert.ok(!isSame(await difference(plain0, aimed0)), 'track_to did not turn the head')
  assert.ok(!isSame(await difference(aimed0, aimed2)), 'the head did not follow the ball over time')
  // A hat rides along with the head group.
  const hat = await app.call('add_3d_object', { shape: 'cylinder', x: 180, y: 120, size: 60, color: '#21a366' })
  const before = await image(app, { time: 0 })
  await app.call('constrain_3d', { id: hat.id, add: [{ kind: 'child_of', target: pair.id }] })
  assert.ok(isSame(await difference(before, await image(app, { time: 0 }))), 'child_of moved the hat when it was made')
  // The info lists them; undo takes the hat's away.
  const info = await app.call('get_canvas_info', {})
  assert.equal(info.groups_3d.find((g) => g.id === pair.id).constraints[0].kind, 'track_to')
  await app.call('undo', {})
  assert.ok(!(await app.call('get_canvas_info', {})).objects_3d.find((o) => o.id === hat.id).constraints, 'undo kept the constraint')
  await app.call('redo', {})
  // Save and reopen.
  const saved2 = await image(app, { time: 2 })
  const file = work('constraints.sxp')
  await app.call('save_image', { path: file })
  await app.call('open_image', { path: file, discard_unsaved: true })
  assert.ok(isSame(await difference(saved2, await image(app, { time: 2 }))), 'the reopened file aims differently')
  const back = await app.call('get_canvas_info', {})
  assert.equal(back.objects_3d.find((o) => o.id === hat.id).constraints[0].kind, 'child_of')
  // Clearing turns the head back to the front.
  const aimedNow = await image(app, { time: 0 })
  const cleared = await app.call('constrain_3d', { id: pair.id, clear: true })
  assert.equal(cleared.constraints.length, 0)
  assert.ok(!isSame(await difference(aimedNow, await image(app, { time: 0 }))), 'clearing left the head turned')
  return 'aim, ride along, limits, undo and saving'
})

check('shape keys: a sculpt becomes a key, its weight is set, keyed and saved', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#ffffff' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 200, y: 200, size: 220, color: '#ff5a36', finish: 'soft-plastic' })
  const rest = await image(app)
  await expectBridgeError(app.call('animate_layer', { keyframes: [{ object: ball.id, shape_key: 'Bulge', time: 0, value: 0 }] }), /no shape key "Bulge"/)
  const r = await app.call('sculpt_3d', { id: ball.id, brush: 'draw', shape_key: 'Bulge', radius: 70, strength: 1, symmetry: 'none', strokes: [{ points: [[150, 200], [200, 170], [250, 200]] }] })
  assert.equal(r.shape_key.name, 'Bulge')
  const info = (await app.call('get_canvas_info', {})).objects_3d.find((o) => o.id === ball.id)
  assert.equal(info.shape_keys[0].value, 0)
  assert.ok(isSame(await difference(rest, await image(app)), { changed: 0.03, mean: 2 }), 'the model changed shape when the sculpt went into a key')
  await app.call('shape_keys_3d', { id: ball.id, set: [{ key: 'Bulge', value: 1 }] })
  const full = await image(app)
  assert.ok(!isSame(await difference(rest, full)), 'the key at full weight did nothing')
  // Sculpting the key again adds to it.
  await app.call('sculpt_3d', { id: ball.id, brush: 'draw', shape_key: 'Bulge', radius: 60, strength: 1, symmetry: 'none', strokes: [{ points: [[160, 250], [240, 250]] }] })
  assert.ok(!isSame(await difference(full, await image(app))), 'the second sculpt did not add to the key')
  await app.call('shape_keys_3d', { id: ball.id, set: [{ key: 'Bulge', value: 0 }] })
  await app.call('animate_layer', { keyframes: [{ object: ball.id, shape_key: 'Bulge', time: 0, value: 0 }, { object: ball.id, shape_key: 'Bulge', time: 1, value: 1 }] })
  const k0 = await image(app, { time: 0 })
  const k1 = await image(app, { time: 1 })
  assert.ok(!isSame(await difference(k0, k1)), 'the keyed weight did not animate')
  const file = work('shapekeys.sxp')
  await app.call('save_image', { path: file })
  await app.call('open_image', { path: file, discard_unsaved: true })
  assert.ok(isSame(await difference(k1, await image(app, { time: 1 }))), 'the reopened key looks different')
  await app.call('shape_keys_3d', { id: ball.id, remove: ['Bulge'] })
  assert.ok(!(await app.call('get_canvas_info', {})).objects_3d.find((o) => o.id === ball.id).shape_keys)
  return 'sculpted, mixed, keyed and saved'
})

check('rigs: a mascot is auto-rigged, posed, keyed, reaches with IK, wears a hat on a bone, and saves', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6' })
  const mk = (o) => app.call('add_3d_object', { finish: 'soft-plastic', ...o })
  const body = await mk({ shape: 'capsule', x: 200, y: 240, size: 100, height: 120, color: '#5b8def' })
  const head = await mk({ shape: 'sphere', x: 200, y: 130, size: 110, color: '#ffd166' })
  const armL = await mk({ shape: 'capsule', x: 268, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: -35 } })
  const armR = await mk({ shape: 'capsule', x: 132, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: 35 } })
  const legL = await mk({ shape: 'capsule', x: 224, y: 320, size: 36, height: 72, color: '#2b2d42' })
  const legR = await mk({ shape: 'capsule', x: 176, y: 320, size: 36, height: 72, color: '#2b2d42' })
  const ids = [body, head, armL, armR, legL, legR].map((o) => o.id)
  const rest = await image(app)
  const markers = {
    head_top: [200, 75], neck: [200, 185], chest: [200, 208], hips: [200, 280],
    shoulder_l: [240, 200], elbow_l: [272, 232], wrist_l: [296, 264], hand_l: [304, 276],
    hip_l: [224, 288], knee_l: [224, 320], ankle_l: [224, 352], toe_l: [224, 356]
  }
  const rig = await app.call('rig_3d', { name: 'Mascot', auto: { template: 'biped', objects: ids, markers } })
  assert.equal(rig.bones.length, 23)
  assert.equal(rig.bound.length, 6)
  assert.ok(rig.bound.find((b) => b.object === head.id).bones.includes('head'))
  assert.ok(!rig.bound.find((b) => b.object === head.id).bones.includes('upper_arm.L'), 'the arm moves the head')
  assert.ok(isSame(await difference(rest, await image(app))), 'binding at rest moved something')
  const boneId = (name) => rig.bones.find((b) => b.name === name).id
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'upper_arm.L', rotation: { z: -110 } }, { bone: 'forearm.L', rotation: { z: -30 } }] })
  const waved = await image(app)
  assert.ok(!isSame(await difference(rest, waved)), 'the pose did nothing')
  const posed = await app.call('rig_3d', { id: rig.id })
  const fore = posed.bones.find((b) => b.name === 'forearm.L').now
  assert.ok(fore.tail[1] < 200, `the hand should be up, it is at y ${fore.tail[1]}`)
  // Keyed bone turns animate it.
  await app.call('rig_3d', { id: rig.id, reset_pose: true })
  assert.ok(isSame(await difference(rest, await image(app))), 'reset_pose left a pose')
  await app.call('animate_layer', { keyframes: [
    { object: boneId('upper_arm.L'), property: 'rotation_z', time: 0, value: 0 },
    { object: boneId('upper_arm.L'), property: 'rotation_z', time: 1, value: -110 }
  ] })
  const k0 = await image(app, { time: 0 })
  const k1 = await image(app, { time: 1 })
  assert.ok(isSame(await difference(rest, k0), { changed: 0.002, mean: 0.5 }), 'frame 0 should be the rest pose')
  assert.ok(!isSame(await difference(k0, k1)), 'the keyed bone did not animate')
  // IK: moving the foot control bends the leg to it.
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'foot_ik.L', position: { x: 20, y: -30 } }] })
  const legNow = (await app.call('rig_3d', { id: rig.id })).bones.find((b) => b.name === 'shin.L').now
  assert.ok(Math.hypot(legNow.tail[0] - 244, legNow.tail[1] - 322) < 3, `the shin should reach the control, its tip is at ${legNow.tail}`)
  // A hat rides the head bone.
  const hat = await mk({ shape: 'cone', x: 200, y: 62, size: 60, height: 50, color: '#ef476f' })
  await app.call('rig_3d', { id: rig.id, attach: [{ object: hat.id, bone: 'head' }] })
  const hatBefore = await image(app)
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'head', rotation: { z: 25 } }] })
  const hatInfo = (await app.call('get_canvas_info', {})).objects_3d.find((o) => o.id === hat.id)
  assert.ok(hatInfo.drawn_box.left > 190, `the hat should lean right with the head, it is drawn from x ${hatInfo.drawn_box.left}`)
  assert.ok(!isSame(await difference(hatBefore, await image(app))))
  // Saves and opens again the same.
  const at1 = await image(app, { time: 1 })
  const file = work('rig.sxp')
  await app.call('save_image', { path: file })
  await app.call('open_image', { path: file, discard_unsaved: true })
  assert.ok(isSame(await difference(at1, await image(app, { time: 1 }))), 'the reopened rig looks different')
  await expectBridgeError(app.call('rig_3d', { id: rig.id, pose: [{ bone: 'tail', rotation: { z: 5 } }] }), /not a bone of this rig/)
  return '23 bones, 6 parts bound, IK and a hat on the head'
})

/** The JSON part of a .glb file. */
/** Part of a picture, as a base64 PNG. */
async function cropped(png, left, top, width, height) {
  return (await sharp(Buffer.from(png, 'base64')).extract({ left, top, width, height }).png().toBuffer()).toString('base64')
}

/** Boxes (x, y down, z, w, h, d) as one OBJ mesh, cut into squares about `cell` across. */
function boxesObj(boxes, cell) {
  const v = [], f = []
  for (const [x, y, z, w, h, d] of boxes) {
    const lo = [x, -y - h, z], size = [w, h, d]
    for (let axis = 0; axis < 3; axis++) for (const end of [0, 1]) {
      const u = (axis + 1) % 3, t = (axis + 2) % 3
      const nu = Math.ceil(size[u] / cell), nt = Math.ceil(size[t] / cell), first = v.length + 1
      for (let i = 0; i <= nu; i++) for (let j = 0; j <= nt; j++) {
        const p = [0, 0, 0]
        p[axis] = lo[axis] + end * size[axis]
        p[u] = lo[u] + (i / nu) * size[u]
        p[t] = lo[t] + (j / nt) * size[t]
        v.push(`v ${p.join(' ')}`)
      }
      for (let i = 0; i < nu; i++) for (let j = 0; j < nt; j++) {
        const q = [first + i * (nt + 1) + j, first + (i + 1) * (nt + 1) + j, first + (i + 1) * (nt + 1) + j + 1, first + i * (nt + 1) + j + 1]
        f.push(`f ${(end ? q : q.reverse()).join(' ')}`)
      }
    }
  }
  return ['o Coat', ...v, ...f].join('\n')
}

function glbJson(path) {
  const b = readFileSync(path)
  return JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString('utf8'))
}

check('characters: skeleton, weights and clips go out to GLB and FBX and come back moving the same', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6' })
  const mk = (o) => app.call('add_3d_object', { finish: 'matte', rotation: { x: 0, y: 0, z: 0 }, ...o })
  const body = await mk({ shape: 'capsule', x: 200, y: 240, size: 100, height: 120, color: '#5b8def' })
  const head = await mk({ shape: 'sphere', x: 200, y: 130, size: 110, color: '#ffd166' })
  const armL = await mk({ shape: 'capsule', x: 268, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { x: 0, y: 0, z: -35 } })
  const armR = await mk({ shape: 'capsule', x: 132, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { x: 0, y: 0, z: 35 } })
  const legL = await mk({ shape: 'capsule', x: 222, y: 325, size: 34, height: 80, color: '#333a56' })
  const legR = await mk({ shape: 'capsule', x: 178, y: 325, size: 34, height: 80, color: '#333a56' })
  const hat = await mk({ shape: 'cone', x: 200, y: 62, size: 60, height: 50, color: '#ef476f' })
  // A face with an expression, left at rest.
  await app.call('sculpt_3d', { id: head.id, brush: 'draw', shape_key: 'Puff', radius: 40, strength: 1, symmetry: 'x', strokes: [{ points: [[170, 140], [180, 145]] }] })
  await app.call('shape_keys_3d', { id: head.id, set: [{ key: 'Puff', value: 0 }] })
  const markers = { head_top: [200, 75], neck: [200, 185], chest: [200, 208], hips: [200, 280], shoulder_l: [240, 200], elbow_l: [272, 232], wrist_l: [296, 264], hand_l: [304, 276], hip_l: [222, 290], knee_l: [222, 325], ankle_l: [222, 355], toe_l: [222, 362, 20] }
  const rig = await app.call('rig_3d', { name: 'Mascot', auto: { template: 'biped', objects: [body.id, head.id, armL.id, armR.id, legL.id, legR.id], markers } })
  await app.call('rig_3d', { id: rig.id, attach: [{ object: hat.id, bone: 'head' }], show_bones: false })
  // A move through IK (the feet stay planted while the hips drop), an arm and the head with its hat.
  await app.call('clips_3d', { rig: rig.id, define: { name: 'Duck', keys: [
    { bone: 'hips', property: 'y', time: 0, value: 0 }, { bone: 'hips', property: 'y', time: 0.5, value: 14 }, { bone: 'hips', property: 'y', time: 1, value: 0 },
    { bone: 'upper_arm.L', property: 'rotation_z', time: 0, value: 0 }, { bone: 'upper_arm.L', property: 'rotation_z', time: 0.5, value: -110 }, { bone: 'upper_arm.L', property: 'rotation_z', time: 1, value: 0 },
    { bone: 'head', property: 'rotation_z', time: 0, value: 0 }, { bone: 'head', property: 'rotation_z', time: 0.5, value: 20 }, { bone: 'head', property: 'rotation_z', time: 1, value: 0 }
  ] } })
  const still = await image(app)
  await app.call('clips_3d', { rig: rig.id, strips: { add: [{ action: 'Duck', start: 0 }] } })
  const mid = await image(app, { time: 0.5 }), late = await image(app, { time: 0.8 })
  assert.ok(!isSame(await difference(still, mid)), 'the clip should move the character')
  const strip = (await app.call('clips_3d', {})).strips[0].id
  await app.call('clips_3d', { strips: { remove: [strip] } })

  const formats = findBlender() ? ['glb', 'fbx'] : ['glb']
  const outs = {}
  for (const f of formats) {
    outs[f] = await app.call('export_3d', { path: work('models', `mascot.${f}`), skeleton: { origin: 'canvas' } })
    assert.deepEqual(outs[f].skeleton.animations.map((a) => a.name), ['Duck'])
    assert.equal(outs[f].notes, undefined)
  }
  const j = glbJson(work('models', 'mascot.glb'))
  assert.equal(j.skins.length, 1, 'every part should share one skin')
  const names = j.skins[0].joints.map((n) => j.nodes[n].name)
  assert.equal(names[0], 'root')
  assert.ok(names.includes('upper_arm.L') && !names.some((n) => /_ik/.test(n)), names.join(' '))
  const skinned = j.nodes.filter((n) => n.skin === 0)
  assert.equal(skinned.length, 1, 'the character should be one mesh')
  assert.equal(j.meshes[skinned[0].mesh].primitives.length, 7, 'six bound parts and the hat')
  // Now the timeline moves the face too: it goes along as a clip that drives the one mesh's shape keys.
  await app.call('animate_layer', { keyframes: [{ object: head.id, shape_key: 'Puff', time: 0, value: 0 }, { object: head.id, shape_key: 'Puff', time: 1, value: 1 }] })
  const unreal = await app.call('export_3d', { path: work('models', 'mascot-ue.glb'), skeleton: { bone_names: 'unreal' } })
  assert.deepEqual(unreal.skeleton.animations.map((a) => a.name), ['Duck', 'Timeline'])
  for (const n of ['root', 'pelvis', 'spine_01', 'upperarm_l', 'calf_r']) assert.ok(unreal.skeleton.rigs[0].bones.includes(n), `${n} missing: ${unreal.skeleton.rigs[0].bones}`)
  // The ground is at zero in that one.
  const u = glbJson(work('models', 'mascot-ue.glb'))
  const lows = u.meshes.flatMap((m) => m.primitives.map((p) => u.accessors[p.attributes.POSITION].min[1]))
  assert.ok(Math.abs(Math.min(...lows)) < 1e-4, `lowest point ${Math.min(...lows)}`)
  assert.deepEqual(u.meshes[0].extras.targetNames, ['Puff'])
  assert.ok(u.meshes[0].primitives.every((p) => p.targets.length === 1))
  assert.equal(u.animations.find((a) => a.name === 'Timeline').channels.filter((c) => c.target.path === 'weights').length, 1)
  await expectBridgeError(app.call('export_3d', { path: work('models', 'x.stl'), skeleton: true }), /can't hold a skeleton/)
  await expectBridgeError(app.call('export_3d', { path: work('models', 'x.glb'), skeleton: { animations: ['Fly'] } }), /no action "fly"/i)

  // Where the model's middle is on the canvas, from the file itself.
  const box = [0, 1, 2].map((c) => {
    const a = j.meshes.flatMap((m) => m.primitives.map((p) => j.accessors[p.attributes.POSITION]))
    return (Math.min(...a.map((x) => x.min[c])) + Math.max(...a.map((x) => x.max[c]))) / 2
  })
  const notes = []
  for (const f of formats) {
    await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6', discard_unsaved: true })
    const back = await app.call('import_3d', { path: work('models', `mascot.${f}`), x: 200 + box[0] * 100, y: 200 - box[1] * 100, z: box[2] * 100, scale: f === 'fbx' ? 1 : 100 })
    assert.ok(back.rig, `${f}: no rig: ${JSON.stringify(back)}`)
    assert.equal(back.rig.skinned, 7)
    assert.ok(back.shape_keys >= 1 || back.shape_keys?.length, `${f}: the face lost its shape key`)
    assert.equal(back.actions.length, 1, `${f}: ${back.actions}`)
    assert.match(back.actions[0], /Duck/)
    await app.call('rig_3d', { id: back.rig.id, show_bones: false })
    const a = await difference(still, await image(app))
    await app.call('clips_3d', { rig: back.rig.id, strips: { add: [{ action: back.actions[0], start: 0 }] } })
    const b = await difference(mid, await image(app, { time: 0.5 })), c = await difference(late, await image(app, { time: 0.8 }))
    notes.push(`${f}: still ${(a.changed * 100).toFixed(2)}%, mid ${(b.changed * 100).toFixed(2)}%, late ${(c.changed * 100).toFixed(2)}% of pixels differ`)
    writeFileSync(work(`character-${f}.png`), Buffer.from(await image(app, { time: 0.5 }), 'base64'))
  }
  writeFileSync(work('character-was.png'), Buffer.from(mid, 'base64'))
  for (const n of notes) for (const m of n.matchAll(/([\d.]+)%/g)) assert.ok(Number(m[1]) < 1.5, notes.join('; '))
  return `${names.length} joints; ${notes.join('; ')}`
})

check('game version: a heavy skinned model gets light and looks the same, with LOD files', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#e9e6df' })
  // A lumpy, dense body with its colours painted on, bound to two bones.
  const body = await app.call('add_3d_object', { shape: 'capsule', x: 200, y: 200, size: 220, height: 270, color: '#c98f6b', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } })
  await app.call('sculpt_3d', { id: body.id, brush: 'clay', radius: 60, strength: 0.6, detail: 3, symmetry: 'none', strokes: [{ points: [[170, 110], [230, 150], [170, 190], [230, 230], [170, 270], [220, 300]] }] })
  await app.call('sculpt_3d', { id: body.id, brush: 'crease', radius: 16, strength: 1, detail: 2.5, symmetry: 'none', strokes: [{ points: [[160, 230], [240, 230]] }, { points: [[165, 255], [235, 255]] }] })
  await app.call('paint_3d', { id: body.id, color: '#2f5d8a', size: 26, strokes: [{ points: [[150, 160], [250, 170]] }, { points: [[190, 280], [215, 300]] }] })
  const rig = await app.call('rig_3d', { name: 'Post', objects: [body.id], add: [{ name: 'lower', head: { x: 200, y: 330 }, tail: { x: 200, y: 200 } }, { name: 'upper', parent: 'lower', head: { x: 200, y: 200 }, tail: { x: 200, y: 70 } }] })
  await app.call('rig_3d', { id: rig.id, bind: [{ object: body.id }], show_bones: false })
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'upper', rotation: { z: 25 } }] })
  const was = await image(app)
  const before = (await app.call('get_canvas_info')).objects_3d.find((o) => o.id === body.id)
  const r = await app.call('game_version_3d', { triangles: 1200, texture: 1024 })
  assert.ok(r.triangles.from > 8000, `the test body should be heavy: ${r.triangles.from}`)
  assert.ok(r.triangles.to <= 1300 && r.triangles.to >= 900, `asked for 1200 triangles, got ${r.triangles.to}`)
  assert.equal(r.parts[0].id, body.id)
  assert.ok(r.parts[0].baked.includes('normal'))
  const now = await image(app)
  writeFileSync(work('game-was.png'), Buffer.from(was, 'base64'))
  writeFileSync(work('game-now.png'), Buffer.from(now, 'base64'))
  const d = await difference(was, now)
  assert.ok(d.changed < 0.03, `the light version should look the same: ${(d.changed * 100).toFixed(1)}% of pixels differ, mean ${d.mean}`)
  // Still bound: it follows the bone.
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'upper', rotation: { z: -25 } }] })
  assert.ok((await difference(now, await image(app))).changed > 0.05, 'the light version should follow its bones')
  const out = await app.call('export_3d', { path: work('models', 'post.glb'), lods: [0.5, 0.2] })
  assert.equal(out.files.length, 3)
  assert.ok(out.lods[0].triangles < out.triangles * 0.56 && out.lods[1].triangles < out.triangles * 0.25, JSON.stringify(out.lods))
  const j = glbJson(out.lods[1].file)
  assert.equal(j.skins.length, 1)
  assert.equal(j.animations, undefined)
  await app.call('undo')
  await app.call('undo')
  assert.ok(isSame(await difference(was, await image(app))), 'undo should bring the heavy model back')
  await expectBridgeError(app.call('game_version_3d', { objects: ['nope'] }), /nothing called "nope"/)
  return `${r.triangles.from} to ${r.triangles.to} triangles, off ${r.parts[0].off} px, ${(d.changed * 100).toFixed(2)}% of pixels differ; LODs ${out.lods.map((l) => l.triangles).join(', ')}; was ${before.shape}`
})

check('materials: metal, glass, lacquer, cloth and dull plastic come back from a GLB as they left', async (app) => {
  await app.call('new_canvas', { width: 500, height: 200, background: '#dfe3e8' })
  const want = {
    Metal: { roughness: 0.32, metalness: 1 },
    Glass: { roughness: 0.05, metalness: 0, transmission: 0.95, ior: 1.45 },
    Lacquer: { roughness: 0.4, metalness: 0, clearcoat: 0.8, clearcoatRoughness: 0.1 },
    Cloth: { roughness: 0.9, metalness: 0, sheen: 0.6, sheenRoughness: 0.5, specular: 0.25 },
    Dull: { roughness: 0.85, metalness: 0, clearcoat: 0, specular: 0.4 }
  }
  const finish = { Metal: 'satin-metal', Glass: 'glass', Lacquer: 'gloss', Cloth: 'matte', Dull: 'matte' }
  let x = 50
  for (const [name, material] of Object.entries(want)) {
    const o = await app.call('add_3d_object', { shape: 'sphere', x, y: 100, size: 80, color: '#a8432f', finish: finish[name], name })
    await app.call('set_material', { ids: [o.id], finish: finish[name], material })
    x += 100
  }
  mkdirSync(work('models'), { recursive: true })
  const was = await image(app)
  await app.call('export_3d', { path: work('models', 'looks.glb'), units_per_pixel: 0.01 })
  await app.call('new_canvas', { width: 500, height: 200, background: '#dfe3e8' })
  await app.call('import_3d', { path: work('models', 'looks.glb'), x: 250, y: 100, scale: 100 })
  const objs = (await app.call('get_canvas_info')).objects_3d
  for (const [name, material] of Object.entries(want)) {
    const o = objs.find((q) => q.name.startsWith(name))
    assert.ok(o, `${name} is missing: ${objs.map((q) => q.name)}`)
    // glTF has no sheen strength: it goes into the sheen's colour, which the pictures below compare.
    if (material.sheen) assert.ok(o.material?.sheen > 0 && o.material.sheenColor, `${name} lost its sheen`)
    for (const [k, v] of Object.entries(material)) if (k !== 'sheen') assert.ok(Math.abs((o.material?.[k] ?? NaN) - v) < 0.02, `${name}: ${k} was ${v}, came back ${o.material?.[k]} (${JSON.stringify(o.material)})`)
    if (finish[name] === 'matte' || finish[name] === 'satin-metal') assert.ok(!(o.material?.clearcoat > 0), `${name} came back lacquered`)
  }
  const now = await image(app)
  writeFileSync(work('looks-was.png'), Buffer.from(was, 'base64'))
  writeFileSync(work('looks-now.png'), Buffer.from(now, 'base64'))
  const d = await difference(was, now)
  assert.ok(d.changed < 0.04, `the looks changed: ${(d.changed * 100).toFixed(1)}% of pixels`)
  return `5 materials, ${(d.changed * 100).toFixed(2)}% of pixels differ`
})

check('character: sliders, hair and clothes fit a rigged figure, go back exactly and survive saving', async (app) => {
  // A plain figure of ordinary proportions, 4 px to the centimetre.
  await app.call('new_canvas', { width: 500, height: 800, background: '#f4efe6', discard_unsaved: true })
  const mk = (o) => app.call('add_3d_object', { finish: 'matte', rotation: { x: 0, y: 0, z: 0 }, color: '#d8a888', ...o })
  const trunk = await mk({ shape: 'capsule', name: 'Trunk', x: 250, y: 305, size: 132, height: 270, depth: 84, color: '#8899aa' })
  const head = await mk({ shape: 'sphere', name: 'Head', x: 250, y: 100, size: 62, height: 92, depth: 78 })
  await mk({ shape: 'cylinder', name: 'Neck', x: 250, y: 160, size: 44, height: 60, depth: 44 })
  const limbs = []
  for (const s of [1, -1]) {
    limbs.push([await mk({ shape: 'capsule', name: 'Arm', x: 250 + s * 92, y: 300, size: 32, height: 250, depth: 32 }), 250 + s * 92, 300])
    limbs.push([await mk({ shape: 'capsule', name: 'Leg', x: 250 + s * 36, y: 560, size: 58, height: 340, depth: 58 }), 250 + s * 36, 560])
  }
  const eyes = []
  for (const [n, s] of [['Eye L', 1], ['Eye R', -1]]) eyes.push(await mk({ shape: 'sphere', name: n, x: 250 + s * 12.8, y: 105, z: 25, size: 10, color: '#ffffff' }))
  // Touched by a brush, a shape becomes a mesh the sliders can reshape.
  for (const [o, x, y] of [[trunk, 250, 290], [head, 250, 85], ...limbs]) await app.call('sculpt_3d', { id: o.id, brush: 'smooth', radius: 8, strength: 0.05, strokes: [{ points: [[x, y], [x + 1, y]] }] })
  const markers = { head_top: [250, 54], neck: [250, 180], chest: [250, 235], hips: [250, 410], shoulder_l: [326, 195], elbow_l: [342, 300], wrist_l: [342, 400], hand_l: [342, 425], hip_l: [286, 420], knee_l: [286, 570], ankle_l: [286, 715], toe_l: [286, 730, 30] }
  const rig = await app.call('rig_3d', { name: 'Figure', auto: { template: 'biped', objects: [trunk.id, head.id, ...limbs.map(([l]) => l.id)], markers } })
  await app.call('rig_3d', { id: rig.id, attach: eyes.map((e) => ({ object: e.id, bone: 'head' })), show_bones: false })
  const bare = await image(app)

  const all = (r) => (assert.notEqual(r.status, 'running'), r)
  const dressed = all(await app.call('character_3d', { hair: { style: 'side_part', color: '#4a2f1c', strands: 2500 }, clothes: [{ kind: 'tshirt', color: '#2f5fb8' }, { kind: 'shorts', color: '#3a3d42' }], wait_seconds: 90 }))
  assert.equal(dressed.head_found, true)
  assert.ok(dressed.made.hair && dressed.clothes.length === 2, JSON.stringify(dressed))
  const shown = (r) => r.parts.filter((p) => !p.hidden).map((p) => p.name)
  assert.ok(['Hair', 'T-shirt', 'Shorts'].every((n) => shown(dressed).includes(n)), shown(dressed).join(', '))
  const worn = await image(app)
  assert.ok((await difference(bare, worn)).changed > 0.05, 'the clothes should show')

  // Sliders, one kind on top of the other, then back to nothing.
  const heavy = await app.call('character_3d', { build: { weight: 1, height: -0.4 }, wait_seconds: 90 })
  assert.deepEqual(heavy.build, { weight: 1, height: -0.4 })
  const big = await image(app)
  assert.ok((await difference(worn, big)).changed > 0.02, 'weight should show')
  await app.call('character_3d', { face: { jaw_width: 1, chin_length: 1, ears_out: 0.5 }, wait_seconds: 90 })
  assert.ok((await difference(big, await image(app))).changed > 0.0005, 'the face should change')
  const file = work('models', 'figure.sxp')
  await app.call('save_image', { path: file })
  await app.call('open_image', { path: file, discard_unsaved: true })
  const back = await app.call('character_3d', { reset: true, wait_seconds: 90 })
  assert.deepEqual([back.build, back.face], [{}, {}])
  const d = await difference(worn, await image(app))
  assert.ok(d.changed < 0.002, `back at zero ${(d.changed * 100).toFixed(2)}% of the picture differs`)
  await expectBridgeError(app.call('character_3d', { build: { wings: 1 } }), /no "wings" slider/)
  await expectBridgeError(app.call('character_3d', { clothes: [{ kind: 'cape' }] }), /kind is one of tank/)

  // The same from the panel: a slider follows the pointer, and one undo takes it back.
  const page = await app.page()
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'select', selectedId: ${JSON.stringify(back.id)}, picked: [] }) })()`)
  const click = (sel, text) => page.evaluate(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim() === ${JSON.stringify(text)}); if (!b) return false; b.scrollIntoView({ block: 'center' }); b.click(); return true })()`)
  await sleep(200)
  assert.ok(await click('.segmented__opt', 'Build'), 'the Character section should be in the 3D panel')
  await sleep(100)
  const before = await image(app)
  const bar = await page.evaluate(`(() => { const s = [...document.querySelectorAll('[role="slider"]')].find((x) => x.getAttribute('aria-label') === 'Weight'); if (!s) return null; s.scrollIntoView({ block: 'center' }); const r = s.getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()`)
  assert.ok(bar, 'no Weight slider')
  const y = bar[1] + bar[3] / 2, mouse = (type, x) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  await mouse('mousePressed', bar[0] + bar[2] * 0.5)
  for (const t of [0.6, 0.75, 0.9]) {
    await mouse('mouseMoved', bar[0] + bar[2] * t)
    await sleep(120)
  }
  await mouse('mouseReleased', bar[0] + bar[2] * 0.9)
  await sleep(300)
  const now = await app.call('character_3d', {})
  assert.ok(now.build.weight > 0.7 && now.build.weight < 0.9, JSON.stringify(now.build))
  await app.call('undo', {})
  assert.deepEqual((await app.call('character_3d', {})).build, {})
  assert.ok(isSame(await difference(before, await image(app))), 'undo should bring the old build back')
  if (process.env.SXPAINT_SHOTS) await page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Color')?.click()`)
  if (process.env.SXPAINT_SHOTS) for (const t of ['Build', 'Hair', 'Clothes']) {
    await click('.segmented__opt', t)
    await page.evaluate(`document.querySelector('.segmented[aria-label="What to change"]').scrollIntoView({ block: 'start' })`)
    await sleep(150)
    writeFileSync(work(`character-${t}.png`), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  }
})

check('weights: a side stays put beside a raised arm, and painting weights works by mouse and by call', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6' })
  // One mesh: a trunk with an arm hanging close beside it, joined at the shoulder.
  mkdirSync(work('models'), { recursive: true })
  writeFileSync(work('models', 'coat.obj'), boxesObj([[130, 120, -30, 100, 200, 60], [238, 120, -20, 40, 200, 40], [214, 120, -20, 40, 32, 40]], 8))
  const got = await app.call('import_3d', { path: work('models', 'coat.obj'), x: 204, y: 220, size: 200 })
  const coat = got.objects?.[0]?.id ?? (await app.call('get_canvas_info')).objects_3d[0].id
  await app.call('update_3d_object', { id: coat, color: '#2f5fb8' })
  const rig = await app.call('rig_3d', { name: 'Coat rig', objects: [coat], show_bones: false, add: [
    { name: 'spine', head: { x: 180, y: 318 }, tail: { x: 180, y: 125 } },
    { name: 'arm', parent: 'spine', head: { x: 250, y: 135 }, tail: { x: 258, y: 318 } }
  ] })
  const side = async (when) => { // how much of the trunk's side moves when the arm lifts
    await app.call('rig_3d', { id: rig.id, reset_pose: true })
    const rest = await image(app)
    await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'arm', rotation: { z: -80 } }] })
    const up = await image(app)
    await app.call('rig_3d', { id: rig.id, reset_pose: true })
    const d = await difference(await cropped(rest, 135, 200, 90, 110), await cropped(up, 135, 200, 90, 110))
    const all = (await difference(rest, up)).changed
    assert.ok(all > 0.02, `the arm should lift (${when}): ${(all * 100).toFixed(1)}%`)
    return d.changed
  }
  await app.call('rig_3d', { id: rig.id, bind: [{ object: coat, mode: 'near' }] })
  const near = await side('near')
  const bound = await app.call('rig_3d', { id: rig.id, bind: [{ object: coat }] })
  assert.equal(bound.bound[0].bones.length, 2)
  const body = await side('body')
  assert.ok(near > 0.02 && body < near * 0.35, `the side moved ${(near * 100).toFixed(1)}% by distance and ${(body * 100).toFixed(1)}% through the body`)
  // By call: give the arm a patch of the side, and take it back.
  const p = await app.call('rig_3d', { id: rig.id, weights: [{ object: coat, bone: 'arm', mode: 'set', at: [170, 250, 30], radius: 45 }, { object: coat, mode: 'smooth', times: 4 }] })
  assert.ok(p.painted[0].points > 5)
  assert.ok((await side('painted by call')) > body + 0.02, 'the painted patch should follow the arm')
  await app.call('rig_3d', { id: rig.id, bind: [{ object: coat }] })
  await expectBridgeError(app.call('rig_3d', { id: rig.id, weights: [{ object: coat, bone: 'nope' }] }), /not a bone/)
  // By mouse: the heat picture shows over the view, never in the picture.
  const arm = rig.bones.find((x) => x.name === 'arm').id
  const clean = await image(app)
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'weights', selectedId: ${JSON.stringify(coat)}, poseBone: ${JSON.stringify(arm)}, sculpt: { brush: 'draw', radius: 40, strength: 1, invert: false, symmetry: 'none', detail: 0 } }) })()`)
  await new Promise((r) => setTimeout(r, 200))
  await page.drag(Array.from({ length: 14 }, (_, i) => [160 + (i % 2) * 24, 200 + i * 7]))
  await new Promise((r) => setTimeout(r, 200))
  writeFileSync(work('weights-ui.png'), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  assert.ok(isSame(await difference(clean, await image(app))), 'at rest, weights change nothing in the picture')
  assert.ok((await side('painted by mouse')) > body + 0.02, 'the stroke should give the arm the side')
  await page.evaluate(`window.__sxpaintTest.three.getState().set({ mode: 'select' })`)
  return `side moves ${(near * 100).toFixed(1)}% by distance, ${(body * 100).toFixed(1)}% through the body`
})

check('clips: a wave clip repeats on a strip, poses mirror from the library, and it all saves', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6' })
  const mk = (o) => app.call('add_3d_object', { finish: 'soft-plastic', ...o })
  const body = await mk({ shape: 'capsule', x: 200, y: 240, size: 100, height: 120, color: '#5b8def' })
  const head = await mk({ shape: 'sphere', x: 200, y: 130, size: 110, color: '#ffd166' })
  const armL = await mk({ shape: 'capsule', x: 268, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: -35 } })
  const armR = await mk({ shape: 'capsule', x: 132, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: 35 } })
  const markers = { head_top: [200, 75], neck: [200, 185], chest: [200, 208], hips: [200, 280], shoulder_l: [240, 200], elbow_l: [272, 232], wrist_l: [296, 264], hand_l: [304, 276] }
  const rig = await app.call('rig_3d', { name: 'Mascot', auto: { template: 'biped', objects: [body.id, head.id, armL.id, armR.id], markers } })
  const rest = await image(app)
  const bone = (name) => rig.bones.find((b) => b.name === name).id
  // Key a wave, then make it a clip and clear the keys.
  await app.call('animate_layer', { keyframes: [
    { object: bone('upper_arm.L'), property: 'rotation_z', time: 0, value: 0 },
    { object: bone('upper_arm.L'), property: 'rotation_z', time: 0.5, value: -120 },
    { object: bone('upper_arm.L'), property: 'rotation_z', time: 1, value: 0 }
  ] })
  const keyedMid = await image(app, { time: 0.5 })
  const cap = await app.call('clips_3d', { rig: rig.id, capture: { name: 'Wave', remove_keys: true } })
  assert.equal(cap.actions.length, 1, 'a new canvas starts without the last one\'s clips')
  assert.equal(cap.actions[0].name, 'Wave')
  assert.equal(cap.actions[0].length, 1)
  assert.ok(isSame(await difference(rest, await image(app, { time: 0.5 }))), 'the keys should be gone')
  const st = await app.call('clips_3d', { rig: rig.id, strips: { add: [{ action: 'Wave', start: 1, repeat: 3 }] } })
  assert.equal(st.strips[0].end, 4)
  assert.ok(isSame(await difference(keyedMid, await image(app, { time: 1.5 }))), 'the strip should play the wave')
  assert.ok(isSame(await difference(keyedMid, await image(app, { time: 3.5 }))), 'and repeat it')
  assert.ok(isSame(await difference(rest, await image(app, { time: 0.5 }))), 'nothing before the strip')
  // The pose library: save a pose, mirror it onto the other side as keyframes.
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'upper_arm.L', rotation: { z: -90 } }] })
  const leftUp = await image(app, { time: 0 })
  const saved = await app.call('clips_3d', { rig: rig.id, save_pose: { name: 'Left up', bones: ['upper_arm.L', 'upper_arm.R'] } })
  assert.equal(saved.poses[0].name, 'Left up')
  await app.call('rig_3d', { id: rig.id, reset_pose: true })
  const ap = await app.call('clips_3d', { rig: rig.id, apply_pose: { pose: 'Left up', mirror: true, time: 0 } })
  assert.ok(ap.keyed >= 2)
  const mirrored = await image(app, { time: 0 })
  assert.ok(!isSame(await difference(rest, mirrored)), 'the mirrored pose did nothing')
  assert.ok(!isSame(await difference(leftUp, mirrored)), 'the mirror raised the same arm')
  const info = await app.call('rig_3d', { id: rig.id })
  void info
  // Saves and opens again.
  const at2 = await image(app, { time: 2.5 })
  const file = work('clips.sxp')
  await app.call('save_image', { path: file })
  await app.call('open_image', { path: file, discard_unsaved: true })
  assert.ok(isSame(await difference(at2, await image(app, { time: 2.5 }))), 'the reopened strip plays differently')
  const listed = await app.call('clips_3d', {})
  assert.equal(listed.strips.length, 1)
  await expectBridgeError(app.call('clips_3d', { rig: rig.id, strips: { add: [{ action: 'Dance' }] } }), /no action "Dance"/)
  return 'captured, repeated, mirrored and saved'
})

check('mocap: a BVH wave is retargeted onto an auto-rigged mascot and plays', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6' })
  const mk = (o) => app.call('add_3d_object', { finish: 'soft-plastic', ...o })
  const body = await mk({ shape: 'capsule', x: 200, y: 240, size: 100, height: 120, color: '#5b8def' })
  const head = await mk({ shape: 'sphere', x: 200, y: 130, size: 110, color: '#ffd166' })
  const armL = await mk({ shape: 'capsule', x: 268, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: -35 } })
  const markers = { head_top: [200, 75], neck: [200, 185], chest: [200, 208], hips: [200, 280], shoulder_l: [240, 200], elbow_l: [272, 232], wrist_l: [296, 264], hand_l: [304, 276] }
  const rig = await app.call('rig_3d', { name: 'Mascot', auto: { template: 'biped', objects: [body.id, head.id, armL.id], markers } })
  // A capture in the usual Mixamo-like names, T-pose first: the left arm waves up over the head and back.
  const joint = (name, off, ch, body) => `JOINT ${name}\n{\nOFFSET ${off}\nCHANNELS ${ch.length} ${ch.join(' ')}\n${body}\n}`
  const rot = ['Zrotation', 'Xrotation', 'Yrotation']
  const end = (off) => `End Site\n{\nOFFSET ${off}\n}`
  const arm = joint('LeftArm', '3 9 0', rot, joint('LeftForeArm', '10 0 0', rot, end('10 0 0')))
  const spine = joint('Spine', '0 10 0', rot, joint('Neck', '0 10 0', rot, joint('Head', '0 3 0', rot, end('0 8 0'))) + '\n' + arm)
  const legs = joint('LeftUpLeg', '2 0 0', rot, joint('LeftLeg', '0 -9 0', rot, joint('LeftFoot', '0 -9 0', rot, end('0 0 3'))))
  const frames = []
  for (let f = 0; f <= 30; f++) {
    const up = 60 * Math.sin((f / 30) * Math.PI) // arm: level to 60° up and back
    const row = Array(30).fill(0)
    row[15] = up // LeftArm Zrotation (channel 15 = after hips 6, spine 3, neck 3, head 3)
    frames.push(row.join(' '))
  }
  const text = `HIERARCHY\nROOT Hips\n{\nOFFSET 0 0 0\nCHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation\n${spine}\n${legs}\n}\nMOTION\nFrames: ${frames.length}\nFrame Time: 0.0333333\n${frames.join('\n')}\n`
  const file = work('wave.bvh')
  writeFileSync(file, text)
  const res = await app.call('clips_3d', { rig: rig.id, import_bvh: { path: file, name: 'Mocap wave', start: 0 } })
  const made = res.made[0]
  assert.equal(made.name, 'Mocap wave')
  assert.equal(made.mapped['upper_arm.L'], 'LeftArm')
  assert.equal(made.mapped['thigh.L'], 'LeftUpLeg')
  assert.ok(made.length > 0.95 && made.length < 1.05, `length ${made.length}`)
  assert.equal(res.strips.length, 1)
  assert.ok(res.made.some((m) => /IK turned off/.test(m.note ?? '')), 'IK should be turned off on the legs')
  // T-pose at the start lifts our A-pose arm level; the middle raises it further.
  const t0 = await image(app, { time: 0 }), mid = await image(app, { time: 0.5 })
  assert.ok(!isSame(await difference(t0, mid)), 'the capture did not move the arm')
  await expectBridgeError(app.call('clips_3d', { rig: rig.id, import_bvh: { text: 'HELLO' } }), /not a BVH file/)
  return `${Object.keys(made.mapped).length} bones mapped, ${made.channels} channels`
})

/** A mono 16-bit WAV of a drum loop: a kick on every beat. */
function drumWav(bpm, first, seconds, rate = 22050) {
  const n = Math.round(seconds * rate)
  const pcm = new Int16Array(n)
  const f = new Float32Array(n)
  for (let i = 0; i < n; i++) f[i] = 0.04 * Math.sin((2 * Math.PI * 220 * i) / rate)
  for (let t = first; t < seconds - 0.2; t += 60 / bpm) {
    const s0 = Math.round(t * rate)
    for (let k = 0; k < 0.2 * rate && s0 + k < n; k++) f[s0 + k] += 0.8 * Math.exp(-k / (0.04 * rate)) * Math.sin((2 * Math.PI * 60 * k) / rate)
  }
  for (let i = 0; i < n; i++) pcm[i] = Math.max(-32767, Math.min(32767, Math.round(f[i] * 32767)))
  const head = Buffer.alloc(44)
  head.write('RIFF', 0); head.writeUInt32LE(36 + n * 2, 4); head.write('WAVE', 8); head.write('fmt ', 12)
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(n * 2, 40)
  return Buffer.concat([head, Buffer.from(pcm.buffer)])
}

check('soundtrack: beats are found, motion is cut to them, it saves and goes into video', async (app) => {
  await app.call('new_canvas', { width: 200, height: 200, background: '#ffffff' })
  const wav = work('loop120.wav')
  writeFileSync(wav, drumWav(120, 0.25, 6))
  const st = (await app.call('soundtrack', { path: wav, fit_timeline: true })).soundtrack
  assert.ok(Math.abs(st.bpm - 120) < 1, `bpm ${st.bpm}`)
  assert.ok(Math.abs(st.first_beats[0] - 0.25) < 0.03 && Math.abs(st.first_beats[1] - 0.75) < 0.03, `beats ${st.first_beats}`)
  assert.ok(Math.abs(st.length - 6) < 0.05)
  // Keys on beats: a pulse on beats 2 and 3.
  await app.call('draw_shapes', { shapes: [{ type: 'circle', cx: 100, cy: 100, r: 40, fill: '#e63946' }] })
  const res = await app.call('animate_layer', { keyframes: [{ property: 'scale', beat: 2, value: 1.3 }, { property: 'scale', beat: 3, value: 1 }] })
  const times = res.keyframes.scale.map((k) => k.time)
  assert.ok(Math.abs(times[0] - st.first_beats[2]) < 0.04 && Math.abs(times[1] - st.first_beats[3]) < 0.04, `keys at ${times}`)
  await expectBridgeError(app.call('animate_layer', { keyframes: [{ property: 'x', beat: 1, time: 1, value: 0 }] }), /time or beat/)
  // Moving the sound moves its beats.
  const moved = (await app.call('soundtrack', { offset: 0.5 })).soundtrack
  assert.ok(Math.abs(moved.first_beats[0] - 0.75) < 0.03)
  // Saves with the project.
  const file = work('sound.sxp')
  await app.call('save_image', { path: file })
  assert.equal((await app.call('soundtrack', { remove: true })).soundtrack, null)
  await app.call('open_image', { path: file, discard_unsaved: true })
  const back = (await app.call('soundtrack', {})).soundtrack
  assert.equal(back.name, 'loop120.wav')
  assert.equal(back.beat_count, moved.beat_count)
  // Into video with its sound.
  await app.call('soundtrack', { fit_bars: 1 })
  const out = await exportVideo(app, { path: work('beat.webm'), format: 'webm', scale: 0.5 })
  assert.ok(out.bytes > 1000)
  assert.equal(out.sound, true, 'the video should carry the sound')
  const mp4 = await exportVideo(app, { path: work('beat.mp4'), format: 'mp4', scale: 0.5 })
  assert.equal(mp4.sound, true, 'and so should the MP4')
  return `${st.bpm} BPM, ${st.beat_count} beats; webm and mp4 with sound`
})

check('pose mode: bones are picked and turned with a real mouse, keyed, and the panels show rigs, clips and sound', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6' })
  const mk = (o) => app.call('add_3d_object', { finish: 'soft-plastic', ...o })
  const body = await mk({ shape: 'capsule', x: 200, y: 240, size: 100, height: 120, color: '#5b8def' })
  const head = await mk({ shape: 'sphere', x: 200, y: 130, size: 110, color: '#ffd166' })
  const armL = await mk({ shape: 'capsule', x: 268, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: -35 } })
  const markers = { head_top: [200, 75], neck: [200, 185], chest: [200, 208], hips: [200, 280], shoulder_l: [240, 200], elbow_l: [272, 232], wrist_l: [296, 264], hand_l: [304, 276] }
  const rig = await app.call('rig_3d', { name: 'Mascot', auto: { template: 'biped', objects: [body.id, head.id, armL.id], markers } })
  const arm = () => app.call('rig_3d', { id: rig.id }).then((r) => r.bones.find((b) => b.name === 'upper_arm.L'))
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'pose', poseBone: null }) })()`)
  const before = await image(app)
  const a0 = await arm()
  const [hx, hy] = a0.now.head, [tx, ty] = a0.now.tail
  // A click on the arm picks it; the Rig section shows it.
  await page.click((hx + tx) / 2, (hy + ty) / 2)
  const picked = await page.evaluate(`window.__sxpaintTest.three.getState().poseBone`)
  assert.equal(picked, a0.id, 'the click should pick the upper arm')
  const panelText = await page.evaluate(`document.body.innerText`)
  assert.ok(/Rig · Mascot/.test(panelText), 'the Rig section shows')
  // Dragging the tail a quarter turn up around the shoulder turns the arm.
  const r = Math.hypot(tx - hx, ty - hy), a = Math.atan2(ty - hy, tx - hx)
  await page.drag(Array.from({ length: 12 }, (_, i) => {
    const ang = a - (i / 11) * (Math.PI / 2)
    return [hx + r * Math.cos(ang), hy + r * Math.sin(ang)]
  }))
  const a1 = await arm()
  assert.ok(a1.pose, 'the drag should pose the arm')
  const up = Math.atan2(a1.now.tail[1] - a1.now.head[1], a1.now.tail[0] - a1.now.head[0])
  let turned = (a - up) * 180 / Math.PI
  turned = ((turned % 360) + 540) % 360 - 180
  assert.ok(Math.abs(turned - 90) < 12, `the arm turned ${turned.toFixed(1)}° on screen (want 90)`)
  assert.ok(!isSame(await difference(before, await image(app))), 'the picture shows the new pose')
  await app.call('undo')
  assert.ok(!(await arm()).pose, 'undo puts the arm back')
  // With the timeline open and Auto-key on, a drag keys the bone. (The press lands on the elbow: the arm, not the forearm, is picked.)
  await page.evaluate(`(() => { const m = window.__sxpaintTest.motion; m.openMotion(); m.useMotion.setState({ autoKey: true }); m.setTime(1) })()`)
  await page.drag(Array.from({ length: 8 }, (_, i) => {
    const ang = a - (i / 7) * (Math.PI / 3)
    return [hx + r * Math.cos(ang), hy + r * Math.sin(ang)]
  }))
  assert.equal(await page.evaluate(`window.__sxpaintTest.three.getState().poseBone`), a0.id, 'a press on the elbow picks the upper arm')
  await page.evaluate(`window.__sxpaintTest.motion.useMotion.setState({ autoKey: false })`)
  const info = await app.call('set_timeline', {})
  const layer = info.animated_layers?.[0]
  assert.ok(layer && Object.keys(layer.keyframes).some((k) => k.startsWith(`obj:${a0.id}:rotation`)), `the drag should key the bone: ${JSON.stringify(layer?.keyframes ?? {}).slice(0, 200)}`)
  // Clips and sound show in the timeline.
  await app.call('clips_3d', { rig: rig.id, capture: { name: 'Lift' } })
  await app.call('clips_3d', { rig: rig.id, strips: { add: [{ action: 'Lift', start: 0.5 }] } })
  const wav = work('pose-beat.wav')
  writeFileSync(wav, drumWav(100, 0.2, 3))
  await app.call('soundtrack', { path: wav })
  await new Promise((r) => setTimeout(r, 200))
  const ui = await page.evaluate(`(() => ({ strip: !!document.querySelector('.mo-strip'), sound: !!document.querySelector('.mo-sound canvas'), text: document.querySelector('.motion')?.innerText ?? '' }))()`)
  assert.ok(ui.strip, 'a clip strip shows in the timeline')
  assert.ok(ui.sound, 'the soundtrack shows in the timeline')
  assert.ok(/pose-beat\.wav/.test(ui.text) && /BPM/.test(ui.text), 'with its name and tempo')
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.three.getState().set({ mode: 'select' }); t.motion.closeMotion() })()`)
  return `picked and turned ${turned.toFixed(0)}°, keyed, strips and sound in the timeline`
})

check('phase 8 goal: a rigged mascot waves with a pose-library clip, cut to the beat of a soundtrack', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#f4efe6' })
  const mk = (o) => app.call('add_3d_object', { finish: 'soft-plastic', ...o })
  const ids = [
    await mk({ shape: 'capsule', x: 200, y: 240, size: 100, height: 120, color: '#5b8def' }),
    await mk({ shape: 'sphere', x: 200, y: 130, size: 110, color: '#ffd166' }),
    await mk({ shape: 'capsule', x: 268, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: -35 } }),
    await mk({ shape: 'capsule', x: 132, y: 232, size: 30, height: 90, color: '#5b8def', rotation: { z: 35 } })
  ].map((o) => o.id)
  const markers = { head_top: [200, 75], neck: [200, 185], chest: [200, 208], hips: [200, 280], shoulder_l: [240, 200], elbow_l: [272, 232], wrist_l: [296, 264], hand_l: [304, 276] }
  const rig = await app.call('rig_3d', { name: 'Mascot', auto: { template: 'biped', objects: ids, markers } })
  const wav = work('goal120.wav')
  writeFileSync(wav, drumWav(120, 0.25, 8))
  const snd = (await app.call('soundtrack', { path: wav, fit_timeline: true })).soundtrack
  assert.ok(Math.abs(snd.bpm - 120) < 1)
  const rest = await image(app, { time: 0 })
  // The pose library: an arm up, and the same arm with the hand out.
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'upper_arm.L', rotation: { z: -125 } }, { bone: 'forearm.L', rotation: { z: -35 } }] })
  const poseIn = (await app.call('clips_3d', { rig: rig.id, save_pose: { name: 'Wave in', bones: ['upper_arm.L', 'forearm.L'] } })).made[0].id
  await app.call('rig_3d', { id: rig.id, pose: [{ bone: 'forearm.L', rotation: { z: 25 } }] })
  const poseOut = (await app.call('clips_3d', { rig: rig.id, save_pose: { name: 'Wave out', bones: ['upper_arm.L', 'forearm.L'] } })).made[0].id
  await app.call('rig_3d', { id: rig.id, reset_pose: true })
  // A two-beat clip from the poses, keyed on beats, then made into an action.
  await app.call('clips_3d', { rig: rig.id, apply_pose: { pose: poseIn, beat: 0 } })
  await app.call('clips_3d', { rig: rig.id, apply_pose: { pose: poseOut, beat: 1 } })
  await app.call('clips_3d', { rig: rig.id, apply_pose: { pose: poseIn, beat: 2 } })
  const wave = await app.call('clips_3d', { rig: rig.id, capture: { name: 'Wave', remove_keys: true } })
  assert.ok(Math.abs(wave.made[0].length - 1) < 0.05, `the clip spans two beats (${wave.made[0].length} s)`)
  // On a strip: from beat 2, one wave every two beats, four times. (Earlier checks may have a "Wave" too: the id is this one.)
  const st = await app.call('clips_3d', { rig: rig.id, strips: { add: [{ action: wave.made[0].id, start_beat: 2, beats: 2, repeat: 4 }] } })
  const beat = (b) => snd.first_beats[0] + b * 0.5
  assert.ok(Math.abs(st.strips[0].start - beat(2)) < 0.03 && Math.abs(st.strips[0].end - beat(10)) < 0.06, `strip ${st.strips[0].start}–${st.strips[0].end}`)
  const at = (b) => image(app, { time: beat(b) })
  const in2 = await at(2), out3 = await at(3), in4 = await at(4), out7 = await at(7)
  assert.ok(isSame(await difference(rest, await at(1))), 'nothing moves before the strip')
  assert.ok(!isSame(await difference(rest, in2)), 'the arm is up on beat 2')
  assert.ok(!isSame(await difference(in2, out3)), 'the hand is out on beat 3')
  assert.ok(isSame(await difference(in2, in4)), 'and back in on beat 4')
  assert.ok(isSame(await difference(out3, out7)), 'out again on beat 7')
  const video = await exportVideo(app, { path: work('mascot-wave.mp4'), format: 'mp4', scale: 0.5 })
  assert.equal(video.sound, true)
  return `waves on beats 2–10 at ${snd.bpm} BPM; mp4 with sound`
})

/** A baked channel's value at time t, read in the app. */
async function channelAt(app, layer, key, t) {
  const page = await app.page()
  return page.evaluate(`(() => { const x = window.__sxpaintTest; const l = x.editor.layerById(${JSON.stringify(layer)}); return x.motion.valueAt(l, ${JSON.stringify(key)}, ${t}) })()`)
}

check('physics: a ball drops and bounces, re-runs the same, undoes in one step, emits copies, and saves', async (app) => {
  await app.call('new_canvas', { width: 400, height: 400, background: '#eeeeee' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 200, y: 80, size: 80, color: '#e4572e', finish: 'soft-plastic' })
  const r = await app.call('simulate', { preset: 'drop-and-bounce', objects: [ball.id], duration: 5 })
  assert.equal(r.baked, true)
  assert.deepEqual(r.bodies, { active: 1, passive: 1, animated: 0 })
  assert.equal(r.settled, 1, 'the ball comes to rest')
  const info = await app.call('get_canvas_info')
  const floor = info.objects_3d.find((o) => o.name === 'Floor')
  const top = floor.y - floor.height / 2
  const y = (t) => channelAt(app, r.layer, `obj:${ball.id}:y`, t)
  const end = await y(r.end)
  assert.ok(Math.abs(end - (top - 40)) < 2.5, `rests on the floor (y ${end.toFixed(1)}, floor top ${top.toFixed(1)})`)
  // It bounces: after first touching the floor it rises again.
  const ys = []
  for (let t = 0; t <= r.end; t += 1 / 30) ys.push(await y(t))
  const hit = ys.findIndex((v) => v > top - 42)
  assert.ok(hit > 0 && Math.min(...ys.slice(hit)) < top - 70, 'it bounces back up')
  // The same settings give the same motion.
  const again = await app.call('simulate', {})
  assert.equal(again.bodies.active, 1)
  assert.equal(await y(1.234), await y(1.234))
  assert.ok(Math.abs((await y(r.end)) - end) < 1e-6, 'same result the second time')
  assert.equal(info.physics_3d[0].bodies.length, 2)
  // Each simulate is one undo step: the preset's floor, settings and keys go together.
  await app.call('undo')
  await app.call('undo')
  const undone = await app.call('get_canvas_info')
  assert.equal(undone.objects_3d.length, 1, 'the floor went with one undo')
  assert.ok(!undone.physics_3d, 'and the settings')
  assert.equal(await y(2), 80, 'and the motion')
  await app.call('redo')
  assert.ok(Math.abs((await y(r.end)) - end) < 1e-6, 'redo brings it back')
  // Emitters: copies wait, hidden, until their time, and are made afresh each run.
  const tpl = await app.call('add_3d_object', { shape: 'cube', x: 200, y: 40, size: 24, color: '#4a90c2', finish: 'soft-plastic' })
  const e = await app.call('simulate', { emit: { object: tpl.id, count: 5, start: 0, end: 1, area: { x: 40, y: 0, z: 0 } }, duration: 2 })
  assert.equal(e.copies, 5)
  const copies = await (await app.page()).evaluate(`window.__sxpaintTest.editor.layerById(${JSON.stringify(e.layer)}).scene.objects.filter((o) => o.physics && o.physics.copyOf === ${JSON.stringify(tpl.id)}).map((o) => ({ id: o.id, name: o.name }))`)
  assert.equal(copies.length, 5, copies.map((c) => c.name).join(', '))
  const last = copies[copies.length - 1]
  assert.equal(await channelAt(app, e.layer, `obj:${last.id}:scale`, 0.5), 0, 'the last copy is hidden at 0.5 s')
  assert.equal(await channelAt(app, e.layer, `obj:${last.id}:scale`, 1.2), 1, 'and shows from 1 s')
  const rerun = await app.call('simulate', {})
  assert.equal(rerun.copies, 5)
  assert.equal((await app.call('get_canvas_info')).objects_3d.length, 3 + 5, 'ball, floor, template and five copies, not ten')
  // Fields and gravity are stored with the scene.
  await app.call('simulate', { fields: [{ kind: 'wind', strength: 200, direction: { x: 1, y: 0, z: 0 } }], gravity: 600, bake: false })
  // Mistakes say what is wrong.
  await expectBridgeError(app.call('simulate', { preset: 'nope' }), /preset must be one of/)
  await expectBridgeError(app.call('simulate', { bodies: [{ id: 'nope' }] }), /no 3D object or group "nope"/)
  await expectBridgeError(app.call('simulate', { bodies: [{ id: ball.id, kind: 'sideways' }] }), /kind must be one of/)
  // Saved and opened again, the settings are there.
  const file = work('physics.sxp')
  await app.call('save_image', { path: file })
  await app.call('open_image', { path: file, discard_unsaved: true })
  const reopened = (await app.call('get_canvas_info')).physics_3d[0]
  assert.equal(reopened.settings.gravity.y, 600)
  assert.equal(reopened.settings.fields[0].kind, 'wind')
  assert.ok(reopened.bodies.some((b) => b.emit?.count === 5))
  // clear takes the baked motion and the copies away.
  const cleared = await app.call('simulate', { clear: true })
  assert.equal(cleared.copies_removed, 5)
  assert.equal(await channelAt(app, reopened.layer, `obj:${ball.id}:y`, 2), 80)
  return `rests at ${end.toFixed(1)} px after bouncing; 5 emitted copies; one undo step`
})

check('3D particles drift as real objects, and scatter strews copies over a surface', async (app) => {
  await app.call('new_canvas', { width: 480, height: 320, background: '#1d2a3a' })
  const snow = await app.call('simulate', { preset: 'snow', count: 30, duration: 2, seed: 5 })
  assert.equal(snow.copies, 30)
  assert.deepEqual(snow.bodies, { active: 30, passive: 0, animated: 0 })
  const page = await app.page()
  const flakes = await page.evaluate(`(() => {
    const x = window.__sxpaintTest, l = x.editor.layerById(${JSON.stringify(snow.layer)}), s = l.scene
    const tpl = s.objects.find((o) => o.name === 'Snow template')
    const copies = s.objects.filter((o) => o.physics && o.physics.copyOf === tpl.id)
    const y = (id, t) => x.motion.valueAt(l, 'obj:' + id + ':y', t)
    return { hidden: tpl.visible === false, falling: copies.filter((c) => y(c.id, 1.5) > y(c.id, 0.5)).length, shown: copies.filter((c) => x.motion.valueAt(l, 'obj:' + c.id + ':scale', 0) !== 0).length }
  })()`)
  assert.ok(flakes.hidden, 'the template is hidden')
  assert.ok(flakes.falling >= 28, `${flakes.falling} of 30 flakes fall`)
  assert.ok(flakes.shown >= 10, `prewarm: ${flakes.shown} flakes are already in the air on the first frame`)
  await expectBridgeError(app.call('simulate', { preset: 'snow', object: 'nope' }), /no 3D object or group "nope"/)

  await app.call('new_canvas', { width: 480, height: 320, background: '#e9e4da' })
  const hill = await app.call('add_3d_object', { shape: 'sphere', x: 240, y: 270, width: 420, height: 120, depth: 260, color: '#7c9a5c', finish: 'matte' })
  const rock = await app.call('add_3d_object', { shape: 'gem', x: 40, y: 40, size: 22, color: '#8a8580', finish: 'matte' })
  const before = await image(app)
  const added = await app.call('add_modifier', { id: rock.id, kind: 'scatter', object: hill.id, count: 80, seed: 4, facing: 'up', scale: [0.6, 1.4] })
  const step = added.modifiers[0]
  assert.equal(step.kind, 'scatter')
  assert.deepEqual([step.count, step.seed, step.facing, step.scale], [80, 4, 'up', [0.6, 1.4]])
  const strewn = await image(app)
  assert.ok((await difference(before, strewn)).changed > 0.03, 'the rocks show on the hill')
  // The copies sit on the hill: the rock's box now spans most of its top.
  const box = await page.evaluate(`(() => {
    const s = window.__sxpaintTest.editor.layers.find((l) => l.scene && l.scene.getObject(${JSON.stringify(rock.id)})).scene
    const g = s.objectMesh(${JSON.stringify(rock.id)}).geometry
    g.computeBoundingBox()
    return { w: (g.boundingBox.max.x - g.boundingBox.min.x) * s.getObject(${JSON.stringify(rock.id)}).size.w }
  })()`)
  assert.ok(box.w > 300, `the copies spread across the hill (${Math.round(box.w)} px wide)`)
  await app.call('update_modifier', { id: rock.id, modifier: step.id, seed: 9 })
  const other = await image(app)
  assert.ok(!isSame(await difference(strewn, other)), 'another seed, another spread')
  await app.call('update_modifier', { id: rock.id, modifier: step.id, seed: 4 })
  assert.ok(isSame(await difference(strewn, await image(app))), 'the same seed gives the same spread')
  // Moving the hill carries the rocks with it.
  await app.call('update_3d_object', { id: hill.id, x: 200 })
  assert.ok(!isSame(await difference(strewn, await image(app))))
  await expectBridgeError(app.call('add_modifier', { id: rock.id, kind: 'scatter', object: rock.id }), /can't sit on the object it copies/)
  await expectBridgeError(app.call('add_modifier', { id: rock.id, kind: 'scatter' }), /needs object/)
  await expectBridgeError(app.call('update_modifier', { id: rock.id, modifier: step.id, scale: [2, 1] }), /min first/)
  return `${flakes.falling} of 30 flakes falling, ${flakes.shown} in the air at the start; 80 rocks over ${Math.round(box.w)} px`
})

check('phase 9 goal: coins pour onto a table from one preset, baked and rendered', async (app) => {
  await app.call('new_canvas', { width: 480, height: 360, background: '#f3efe8' })
  const r = await app.call('simulate', { preset: 'coins-pour', count: 20, seed: 3 })
  assert.deepEqual(r.bodies, { active: 20, passive: 1, animated: 0 })
  assert.equal(r.copies, 20)
  const page = await app.page()
  // Where each coin ends up, against the table's top surface.
  const ends = await page.evaluate(`(() => {
    const x = window.__sxpaintTest, l = x.editor.layerById(${JSON.stringify(r.layer)}), s = l.scene
    const v = (id, p) => x.motion.valueAt(l, 'obj:' + id + ':' + p, ${r.end})
    const table = s.objects.find((o) => o.name === 'Table')
    return {
      table: { x: table.position.x, top: table.position.y - table.size.h / 2, w: table.size.w, d: table.size.d },
      coins: s.objects.filter((o) => o.physics && o.physics.copyOf).map((o) => ({ x: v(o.id, 'x'), y: v(o.id, 'y'), z: v(o.id, 'z'), h: o.size.h }))
    }
  })()`)
  assert.equal(ends.coins.length, 20)
  const on = ends.coins.filter((c) => Math.abs(c.x - ends.table.x) < ends.table.w / 2 && Math.abs(c.z) < ends.table.d / 2 && c.y < ends.table.top && c.y > ends.table.top - 12 * c.h)
  assert.ok(on.length >= 18, `${on.length} of 20 coins end on the table`)
  // A coin may roll off an edge, but none sinks into the table where it stands.
  const over = ends.coins.filter((c) => Math.abs(c.x - ends.table.x) < ends.table.w / 2 - 20 && Math.abs(c.z) < ends.table.d / 2 - 20)
  assert.ok(!over.some((c) => c.y > ends.table.top + 1), `none fall through it (${JSON.stringify(over.filter((c) => c.y > ends.table.top + 1))})`)
  // Coins in the air early, a pile at the end: the frames differ, and a path-traced render of the last frame works.
  assert.ok(!isSame(await difference(await image(app, { time: 0.6 }), await image(app, { time: r.end }))))
  const pic = await app.call('render_3d', { engine: 'path', samples: 24, time: r.end, layers: false, folder: work('pour') })
  assert.equal(pic.outputs.length, 1)
  assert.ok(existsSync(pic.outputs[0].file))
  const rest = await app.call('render_3d', { engine: 'path', samples: 24, layers: false, folder: work('pour-rest') })
  assert.ok(!isSame(await difference(readFileSync(pic.outputs[0].file), readFileSync(rest.outputs[0].file))), 'the render shows the pile, not the scene at rest')
  return `${on.length} of 20 on the table; simulated in ${r.sim_ms} ms; path-traced the last frame`
})

check('batch: many calls as one undo step, with answers passed along, undone whole when a step fails', async (app) => {
  await app.call('new_canvas', { width: 320, height: 200, background: '#ffffff' })
  const before = await image(app)
  const b = await app.call('batch', { label: 'Badge', steps: [
    { method: 'add_layer', params: { name: 'Badge' } },
    { method: 'draw_shapes', params: { layer: '$0.id', shapes: [{ type: 'rect', x: 40, y: 40, width: 120, height: 60, fill: '#1f3b2d' }] } },
    { method: 'add_3d_object', params: { shape: 'sphere', x: 240, y: 100, size: 60, color: '#d9a441' } },
    { method: 'update_3d_object', params: { id: '$2.id', z: 20 } }
  ] })
  assert.equal(b.done, 4)
  assert.equal(b.steps[3].id ?? b.steps[2].id, b.steps[2].id)
  const info = await app.call('get_canvas_info')
  assert.ok(info.layers.some((l) => l.name === 'Badge'))
  assert.equal(info.objects_3d.length, 1)
  await app.call('undo')
  const undone = await app.call('get_canvas_info')
  assert.ok(!undone.layers.some((l) => l.name === 'Badge') && !undone.objects_3d?.length, 'one undo takes all four steps')
  assert.ok(isSame(await difference(before, await image(app))))
  await app.call('redo')
  assert.equal((await app.call('get_canvas_info')).objects_3d.length, 1, 'redo brings them all back')
  // A failing step undoes the steps before it, and says which failed.
  const layers = (await app.call('get_canvas_info')).layers.length
  await expectBridgeError(app.call('batch', { steps: [{ method: 'add_layer', params: { name: 'Gone' } }, { method: 'update_layer', params: { layer: 'nope' } }] }), /steps\[1\] \(update_layer\) failed: .*Nothing was changed/)
  assert.equal((await app.call('get_canvas_info')).layers.length, layers)
  await app.call('batch', { atomic: false, steps: [{ method: 'add_layer', params: { name: 'Kept' } }, { method: 'update_layer', params: { layer: 'nope' } }] }).catch(() => {})
  assert.ok((await app.call('get_canvas_info')).layers.some((l) => l.name === 'Kept'), 'atomic: false keeps the steps that worked')
  await expectBridgeError(app.call('batch', { steps: [{ method: 'render_3d', params: {} }] }), /can't go in a batch/)
  await expectBridgeError(app.call('batch', { steps: [{ method: 'update_layer', params: { layer: '$1.id' } }] }), /hasn't run yet/)
  await expectBridgeError(app.call('batch', { steps: [{ method: 'nope' }] }), /unknown method "nope"/)
  return '4 steps in one undo; failure rolls back'
})

check('cards: a 2D layer stands in 3D, cut out by its alpha, turns, and saves', async (app) => {
  await app.call('new_canvas', { width: 400, height: 300, background: '#f1ece3' })
  const tag = await app.call('add_layer', { name: 'Tag' })
  await app.call('draw_shapes', { shapes: [{ type: 'rect', x: 120, y: 100, width: 160, height: 80, fill: '#1f3b2d' }] })
  const flat = await image(app)
  const card = await app.call('add_3d_object', { card: tag.id })
  assert.equal(card.card.hidden, true)
  assert.deepEqual(card.card.box, { x: 119, y: 99, w: 162, h: 82 })
  const info = await app.call('get_canvas_info')
  assert.equal(info.layers.find((l) => l.id === tag.id).visible, false, 'the 2D layer is hidden')
  // Facing the viewer, the card looks like the layer it came from: the clear border is cut away.
  const d = await difference(flat, await image(app), 40)
  assert.ok(d.changed < 0.03, `the card matches the layer (${(d.changed * 100).toFixed(1)}% differ)`)
  await app.call('update_3d_object', { id: card.id, rotation: { y: 50 } })
  const turned = await image(app)
  assert.ok((await difference(flat, turned)).changed > 0.02, 'turned, it foreshortens')
  // One undo takes the card and shows the layer again.
  await app.call('undo')
  await app.call('undo')
  const back = await app.call('get_canvas_info')
  assert.ok(!back.objects_3d?.length && back.layers.find((l) => l.id === tag.id).visible)
  await app.call('redo')
  await app.call('redo')
  const file = work('card.sxp')
  await app.call('save_image', { path: file })
  await app.call('open_image', { path: file, discard_unsaved: true })
  assert.ok(isSame(await difference(turned, await image(app))), 'the card comes back from the file')
  await expectBridgeError(app.call('add_3d_object', { card: (await app.call('add_layer', { name: 'Empty' })).id }), /is empty/)
  return 'card cut out and turned; survives saving'
})

check('check_print: a closed solid prints, a flat card does not until fix gives it a wall', async (app) => {
  await app.call('new_canvas', { width: 400, height: 300, background: '#ffffff' })
  // Square to the bed: the default display tilt would make its lower faces overhang.
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 120, y: 150, size: 100, color: '#d9a441', rotation: { x: 0, y: 0, z: 0 } })
  const ok = await app.call('check_print', { size_mm: 40 })
  assert.equal(ok.printable, true, JSON.stringify(ok.objects[0].issues))
  const c = ok.objects[0]
  assert.equal(c.closed, true)
  assert.ok(Math.max(c.size_mm.x, c.size_mm.y, c.size_mm.z) > 39.9, JSON.stringify(c.size_mm))
  assert.ok(c.volume_cm3 > 50 && c.volume_cm3 < 64.1, `volume ${c.volume_cm3}`)
  assert.ok(c.grams_pla > 60)
  const plane = await app.call('add_3d_object', { shape: 'plane', x: 300, y: 150, size: 100, color: '#1f3b2d' })
  const flat = await app.call('check_print', { objects: [plane.id], size_mm: 40 })
  assert.equal(flat.printable, false)
  assert.match(flat.objects[0].issues.join(' '), /open edges/)
  const fixed = await app.call('check_print', { objects: [plane.id], size_mm: 40, fix: true })
  assert.equal(fixed.fixed?.[0]?.step, 'solidify')
  assert.equal(fixed.objects[0].closed, true, JSON.stringify(fixed.objects[0]))
  await app.call('undo')
  assert.ok(!(await app.call('get_canvas_info')).objects_3d.find((o) => o.id === plane.id).modifiers?.length, 'fix is one undo step')
  await expectBridgeError(app.call('check_print', { size_mm: 0 }), /size_mm must be/)
  void cube
  return `cube ${c.volume_cm3} cm³ printable; plane fixed with a ${fixed.fixed[0].thickness_px} px wall`
})

/** Grain in a patch of a PNG: the spread of each pixel's difference from the mean of its neighbours, 0-255. */
async function grain(png, x0, y0, w, h) {
  const { data, width } = await pixels(png)
  let s = 0, s2 = 0, n = 0
  for (let y = y0 + 1; y < y0 + h - 1; y++) {
    for (let x = x0 + 1; x < x0 + w - 1; x++) {
      const at = (xx, yy) => { const i = (yy * width + xx) * 4; return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2] }
      const d = at(x, y) - (at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1)) / 4
      s += d; s2 += d * d; n++
    }
  }
  return Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2))
}

check('native core: it runs as its own process, and a crash leaves the document and the next request fine', async (app) => {
  const page = await app.page()
  const before = await page.evaluate('window.sxpaint.nativeStatus()')
  assert.equal(before.installed, true, `the native core should be built into the test app: ${JSON.stringify(before)}`)
  assert.ok(before.info.threads >= 1 && typeof before.info.pid === 'number')
  await app.call('new_canvas', { width: 320, height: 240, background: '#ffffff' })
  await app.call('draw_shapes', { shapes: [{ type: 'rect', x: 40, y: 40, width: 120, height: 80, fill: '#2266cc' }] })
  const info = await app.call('get_canvas_info', {})
  const crash = await page.evaluate(`window.sxpaint.nativeCall({ op: 'crash' }).then(() => 'answered', (e) => e.message)`)
  assert.match(crash, /native core stopped .*document is fine/i, crash)
  const after = await page.evaluate('window.sxpaint.nativeStatus()')
  assert.equal(after.crashes, before.crashes + 1)
  assert.ok(after.info && after.info.pid !== before.info.pid, 'a fresh core answers after the crash')
  const still = await app.call('get_canvas_info', {})
  assert.deepEqual(still.layers.map((l) => l.id), info.layers.map((l) => l.id))
  // The app's own work goes on: a denoise through the restarted core.
  const out = await page.evaluate(`(async () => {
    const w = 64, h = 64, c = new Float32Array(w * h * 4)
    for (let i = 0; i < w * h; i++) { const v = 0.5 + (Math.sin(i * 12.9898) * 43758.5453 % 1) * 0.3; c.set([v, v, v, 1], i * 4) }
    const lens = new Uint8Array(c.buffer)
    const r = await window.sxpaint.nativeCall({ op: 'denoise', width: w, height: h, format: 'float' }, lens)
    return { engine: r.header.engine, bytes: r.payload.byteLength }
  })()`)
  assert.equal(out.bytes, 64 * 64 * 16)
  return `crash reported (${crash.slice(0, 60)}…), core restarted (pid ${before.info.pid} → ${after.info.pid}), ${out.engine} denoise after`
})

check('embree: occlusion is ray traced in the native core, agrees with the GPU bake, and neighbours shade it', async (app) => {
  const page = await app.page()
  const status = await page.evaluate('window.sxpaint.nativeStatus()')
  assert.equal(status.info.embree, true, `the test core has Embree: ${JSON.stringify(status.info)}`)
  await app.call('new_canvas', { width: 800, height: 600, background: '#e9e4dc' })
  await app.call('add_3d_object', { shape: 'cube', x: 400, y: 420, width: 520, height: 40, depth: 320, color: '#9a9a9a', finish: 'matte' })
  const ring = await app.call('add_3d_object', { shape: 'torus', x: 400, y: 340, width: 260, height: 260, depth: 120, color: '#c9c3b8', finish: 'matte', rx: 90 })
  const maps = {}, runs = {}
  for (const [name, embree, neighbours] of [['gpu', false, false], ['embree', true, false], ['neighbours', true, true]]) {
    await page.evaluate(`window.__sxpaintTest.native.embree = ${embree}`)
    mkdirSync(work('occ', name), { recursive: true })
    runs[name] = await app.call('bake_3d', { id: ring.id, occlusion: true, flatten: false, folder: work('occ', name), maps: ['occlusion'], neighbours })
    maps[name] = await pixels(readFileSync(runs[name].files[0]))
  }
  await page.evaluate('window.__sxpaintTest.native.embree = true')
  assert.equal(runs.gpu.occlusionEngine, 'gpu')
  assert.equal(runs.embree.occlusionEngine, 'embree')
  assert.equal(runs.neighbours.occlusionEngine, 'embree')
  assert.equal(runs.embree.flattened, false, 'flatten: false only saves the maps')
  const n = maps.gpu.width * maps.gpu.height
  const mean = (m) => { let s = 0; for (let i = 0; i < n; i++) s += m.data[i * 4]; return s / n }
  const grainOf = (m) => { let s = 0, c = 0; for (let i = 1; i < n; i++) if (i % m.width) { s += Math.abs(m.data[i * 4] - m.data[i * 4 - 4]); c++ } return s / c }
  const mg = mean(maps.gpu), me = mean(maps.embree)
  assert.ok(Math.abs(mg - me) < 4, `the ray-traced and GPU bakes agree on average: ${me.toFixed(1)} vs ${mg.toFixed(1)}`)
  assert.ok(me < 245, `a torus shades its own inside (${me.toFixed(1)})`)
  const grain = grainOf(maps.embree)
  assert.ok(grain < 0.6, `the ray-traced map is smooth (grain ${grain.toFixed(2)})`)
  let darker = 0, black = 0
  for (let i = 0; i < n; i++) {
    if (maps.embree.data[i * 4] - maps.neighbours.data[i * 4] > 20) darker++
    if (maps.neighbours.data[i * 4] < 8) black++
  }
  assert.ok(darker / n > 0.3, `the slab shades the ring (${((darker / n) * 100).toFixed(0)}% of texels darker)`)
  assert.ok(black > 0, 'where the ring sinks into the slab it is fully hidden')
  // A neighbour bake needs Embree; without it the call says so rather than ignoring the slab.
  await page.evaluate('window.__sxpaintTest.native.embree = false')
  const refused = await app.call('bake_3d', { id: ring.id, occlusion: true, flatten: false, neighbours: true }).then(() => 'baked', (e) => e.message)
  await page.evaluate('window.__sxpaintTest.native.embree = true')
  assert.match(refused, /neighbours needs the native core's Embree/, refused)
  return `Embree ${status.info.embree_version}: ${runs.embree.occlusionMs} ms vs GPU ${runs.gpu.occlusionMs} ms, means ${me.toFixed(1)}/${mg.toFixed(1)}, grain ${grain.toFixed(2)} vs ${grainOf(maps.gpu).toFixed(2)}, neighbours darken ${((darker / n) * 100).toFixed(0)}%`
})

check('embree: a ball baked onto a box makes the box light like the ball, as one undo step, and thickness maps measure walls', async (app) => {
  await app.call('new_canvas', { width: 600, height: 600, background: '#2a2a2a' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 300, y: 300, size: 260, color: '#d8d2c8', finish: 'matte' })
  const box = await app.call('add_3d_object', { shape: 'cube', x: 300, y: 300, size: 200, color: '#d8d2c8', finish: 'matte' })
  const lum = async (img) => { const p = await pixels(img.data); return (x, y) => { const i = (y * p.width + x) * 4; return (p.data[i] + p.data[i + 1] + p.data[i + 2]) / 3 } }
  await app.call('update_3d_object', { id: box.id, visible: false })
  const sphere = await lum(await app.call('get_canvas_image', { max_size: 600 }))
  await app.call('update_3d_object', { id: box.id, visible: true })
  await app.call('update_3d_object', { id: ball.id, visible: false })
  const flat = await lum(await app.call('get_canvas_image', { max_size: 600 }))
  await app.call('update_3d_object', { id: ball.id, visible: true })
  const info0 = await app.call('get_canvas_info')
  mkdirSync(work('hilo'), { recursive: true })
  const r = await app.call('bake_3d', { id: box.id, from: ball.id, cage: 80, folder: work('hilo'), maps: ['normal'] })
  assert.ok(r.fromDetail.hitShare > 0.95, `rays found the ball (${r.fromDetail.hitShare})`)
  assert.ok(r.pictures.includes('normal') && r.files.length === 1, JSON.stringify(r))
  const baked = await lum(await app.call('get_canvas_image', { max_size: 600 }))
  // On the box's front face, the baked box should shade like the ball, where the plain one is flat.
  let dFlat = 0, dBaked = 0, c = 0
  for (let y = 240; y < 360; y += 2) for (let x = 240; x < 360; x += 2) { dFlat += Math.abs(sphere(x, y) - flat(x, y)); dBaked += Math.abs(sphere(x, y) - baked(x, y)); c++ }
  assert.ok(dBaked / c < (dFlat / c) * 0.5, `the baked box lights like the ball: ${(dBaked / c).toFixed(1)} vs ${(dFlat / c).toFixed(1)} levels off`)
  const info = await app.call('get_canvas_info')
  assert.equal(info.objects_3d.find((o) => o.id === ball.id).visible, false, 'the ball is hidden after the bake')
  // Errors: the same object, and an object that is too far away for the cage.
  const self = await app.call('bake_3d', { id: box.id, from: box.id }).then(() => 'baked', (e) => e.message)
  assert.match(self, /another object/, self)
  await app.call('undo')
  const back = await app.call('get_canvas_info')
  assert.deepEqual(back.objects_3d.map((o) => [o.id, o.visible ?? true, !!o.mesh]), info0.objects_3d.map((o) => [o.id, o.visible ?? true, !!o.mesh]), 'one undo puts both back')
  const far = await app.call('add_3d_object', { shape: 'sphere', x: 520, y: 520, size: 60, color: '#888888' })
  const missed = await app.call('bake_3d', { id: box.id, from: far.id, cage: 5 }).then(() => 'baked', (e) => e.message)
  assert.match(missed, /Almost no rays found .*larger cage/, missed)
  // Thickness: a 20 px plate reads thin (dark), the 200 px box thick (white).
  await app.call('new_canvas', { width: 600, height: 600, background: '#2a2a2a' })
  const plate = await app.call('add_3d_object', { shape: 'cube', x: 300, y: 300, width: 300, height: 20, depth: 300, color: '#888888' })
  mkdirSync(work('thick'), { recursive: true })
  const t = await app.call('bake_3d', { id: plate.id, flatten: false, folder: work('thick'), maps: ['thickness'] })
  const tp = await pixels(readFileSync(t.files[0]))
  const hist = new Array(256).fill(0)
  for (let i = 0; i < tp.width * tp.height; i++) hist[tp.data[i * 4]]++
  // The plate's big faces are 20 px thick: 20 / 150 of white, about 34.
  const mode = hist.indexOf(Math.max(...hist))
  assert.ok(mode > 20 && mode < 50, `the plate's faces read about 34 (20 px of 150): most texels are ${mode}`)
  return `ball onto box ${r.fromDetail.ms} ms, ${(dBaked / c).toFixed(1)} vs ${(dFlat / c).toFixed(1)} levels off the ball; plate thickness ${mode}/255`
})

check('smoke: a plume rises, fire glows, a ceiling spreads it, scrubbing repeats, path traces, one undo step', async (app) => {
  const page = await app.page()
  const flat = { x: 0, y: 0, z: 0 }
  const at = async (t, box) => boxBrightness(await image(app, { time: t }), ...box)
  // Smoke off a ball on a dark canvas: by 3 s the plume stands well above it.
  await app.call('new_canvas', { width: 512, height: 512, background: '#1d2330' })
  await app.call('set_timeline', { duration: 5, fps: 30, time: 0 })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 430, size: 60, color: '#8a8f99', rotation: flat })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  const steps = await page.evaluate('window.__sxpaintTest.editor.history.index')
  const r = await app.call('smoke', { object: ball.id, preset: 'smoke' })
  assert.equal(r.kind, 'smoke')
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), steps + 1, 'smoke is one undo step')
  assert.ok(r.emitter_cells > 50, `the ball fills cells: ${r.emitter_cells}`)
  assert.ok(r.plume && r.plume.top < 400 - 150, `the plume rises: top at y ${r.plume?.top} over a ball topped at 400`)
  const above = [0.4, 0.45, 0.6, 0.7]
  const early = await at(0.1, above), late = await at(3, above)
  assert.ok(late > early + 25, `smoke shows above the ball (${early.toFixed(1)} at 0.1 s, ${late.toFixed(1)} at 3 s)`)
  // The same frame whichever way the timeline got there.
  const first = await image(app, { time: 2 })
  await image(app, { time: 4 })
  await image(app, { time: 0.5 })
  assert.ok(isSame(await difference(first, await image(app, { time: 2 }), 2)), 'a frame comes out the same after scrubbing past it and back')
  // Path tracing draws it too.
  await app.call('set_timeline', { time: 3 })
  const traced = await app.call('render_3d', { engine: 'path', samples: 16, layers: false, folder: work('smoke-path') })
  const shot = readdirSync(work('smoke-path')).find((n) => n.endsWith('.png'))
  assert.ok(shot, `render_3d wrote a picture: ${JSON.stringify(traced.outputs)}`)
  const tracedPng = readFileSync(join(work('smoke-path'), shot)).toString('base64')
  const tracedAbove = await boxBrightness(tracedPng, ...above)
  assert.ok(tracedAbove > early + 25, `the path-traced frame shows the smoke (${tracedAbove.toFixed(1)})`)
  await app.call('set_timeline', { time: 0 })
  // One undo takes it away.
  await app.call('undo')
  const gone = await at(3, above)
  assert.ok(Math.abs(gone - early) < 4, `undo removes the smoke (${gone.toFixed(1)})`)
  await app.call('redo')

  // A ceiling over it: the smoke spreads out sideways under it.
  const spread = async (ceiling) => {
    await app.call('new_canvas', { width: 512, height: 512, background: '#1d2330' })
    const b = await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 430, size: 60, color: '#8a8f99', rotation: flat })
    // The plume is measured at the end of the timeline, which earlier checks may have left longer.
    await app.call('set_timeline', { duration: 5, fps: 30, time: 0 })
    if (ceiling) await app.call('add_3d_object', { shape: 'cube', x: 256, y: 250, width: 420, height: 14, depth: 300, color: '#6b7280', rotation: flat, round: 0 })
    const out = await app.call('smoke', { object: b.id, preset: 'smoke', size: { width: 420, height: 400, depth: 300 } })
    return out
  }
  const open = await spread(false), roofed = await spread(true)
  assert.equal(roofed.colliders, 1)
  assert.ok(roofed.plume.top > 250 - 10, `the ceiling holds the smoke below it: top ${roofed.plume.top}`)
  const wOpen = open.plume.right - open.plume.left, wRoof = roofed.plume.right - roofed.plume.left
  assert.ok(wRoof > wOpen + 60, `under the ceiling it spreads: ${wOpen} px wide in the open, ${wRoof} px under the ceiling`)

  // A campfire: flames over the log, and their light on it.
  await app.call('new_canvas', { width: 512, height: 512, background: '#1d2330' })
  const log = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 440, width: 90, height: 24, depth: 50, color: '#5a3b26', rotation: flat })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  const f = await app.call('smoke', { object: log.id, preset: 'campfire' })
  assert.equal(f.kind, 'fire')
  assert.ok(f.plume.flame_cells > 100, `flames burn: ${f.plume.flame_cells} cells`)
  const flame = await boxColour(await image(app, { time: 1.5 }), 0.44, 0.7, 0.56, 0.82)
  assert.ok(flame[0] > 150 && flame[0] > flame[2] + 60, `the flames glow orange (${flame.map(Math.round)})`)
  await expectBridgeError(app.call('smoke', { object: 'nope' }), /no 3D object/)
  return `plume to y ${r.plume.top} in ${r.sim_ms} ms (${r.grid.join('x')}, ${r.ms_per_frame} ms a frame); under a ceiling ${wOpen} → ${wRoof} px wide; flames ${flame.map(Math.round)}`
})

check('subsurface: skin glows warm in the quick view and the path tracer, one undo step', async (app) => {
  const page = await app.page()
  const flat = { x: 0, y: 0, z: 0 }
  // A path render of a bigger scene first: the tracer once kept its groups and lost objects from the next scene.
  await app.call('new_canvas', { width: 256, height: 144, background: '#1b1f27' })
  for (let i = 0; i < 6; i++) await app.call('add_3d_object', { shape: 'cube', x: 30 + i * 40, y: 72, size: 30, color: '#8899aa' })
  await app.call('render_3d', { engine: 'path', samples: 2, layers: false, folder: work('sss-before') })
  // Two equal balls, one turned to skin, with a light behind them.
  await app.call('new_canvas', { width: 512, height: 288, background: '#1b1f27' })
  const plain = await app.call('add_3d_object', { shape: 'sphere', x: 150, y: 144, size: 170, color: '#e2b195', finish: 'soft-plastic', rotation: flat })
  const skin = await app.call('add_3d_object', { shape: 'sphere', x: 362, y: 144, size: 170, color: '#e2b195', finish: 'soft-plastic', rotation: flat })
  await app.call('set_3d_lighting', { preset: 'Studio', intensity: 0.6 })
  await app.call('add_3d_light', { kind: 'point', x: 256, y: 80, z: -260, power: 4, color: '#ffffff' })
  const steps = await page.evaluate('window.__sxpaintTest.editor.history.index')
  await app.call('set_material', { ids: [skin.id], preset: 'skin' })
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), steps + 1, 'the preset is one undo step')
  const warmth = ([r, g]) => r - g
  const left = [0.2, 0.4, 0.38, 0.6], right = [0.62, 0.4, 0.8, 0.6]
  const quick = await image(app, {})
  // Lit head-on the two look alike; toward the shaded edge light soaks round under the skin, red.
  const qPlain = await boxColour(quick, 0.24, 0.74, 0.34, 0.78), qSkin = await boxColour(quick, 0.66, 0.74, 0.76, 0.78)
  assert.ok(warmth(qSkin) > warmth(qPlain) + 15, `the quick view shows the red under the skin (${qPlain.map(Math.round)} plain, ${qSkin.map(Math.round)} skin)`)
  // The path tracer walks light through the inside: the ball comes out opaque and warm, not grey.
  const folder = work('sss-path')
  rmSync(folder, { recursive: true, force: true })
  const traced = await app.call('render_3d', { engine: 'path', samples: 24, layers: false, folder })
  const shot = existsSync(folder) && readdirSync(folder).find((n) => n.endsWith('.png'))
  assert.ok(shot, `render_3d wrote a picture: ${JSON.stringify(traced.outputs)}`)
  const png = readFileSync(join(folder, shot)).toString('base64')
  const { data, width, height } = await pixels(png)
  let clear = 0, all = 0
  for (let y = Math.floor(height * 0.4); y < height * 0.6; y++) {
    for (let x = Math.floor(width * 0.62); x < width * 0.8; x++) {
      all++
      if (data[(y * width + x) * 4 + 3] < 250) clear++
    }
  }
  assert.ok(clear / all < 0.02, `the traced skin is solid, not see-through (${clear} of ${all} pixels clear)`)
  const pPlain = await boxColour(png, ...left), pSkin = await boxColour(png, ...right)
  assert.ok(warmth(pSkin) > warmth(pPlain) + 12, `the traced skin is warm (${pPlain.map(Math.round)} plain, ${pSkin.map(Math.round)} skin)`)
  assert.ok(pSkin[0] > 150, `the traced skin is lit, not dark (${pSkin.map(Math.round)})`)
  // One undo makes it the plain ball again.
  await app.call('undo')
  const back = await boxColour(await image(app, {}), 0.66, 0.74, 0.76, 0.78)
  assert.ok(Math.abs(warmth(back) - warmth(qPlain)) < 8, `undo takes the skin off (${back.map(Math.round)})`)
  return `quick ${qSkin.map(Math.round)}, traced ${pSkin.map(Math.round)} vs ${pPlain.map(Math.round)}`
})

check('cloth: a flag waves from its pinned edge, a cloth drapes over a box, a balloon bounces, each one undo step', async (app) => {
  const rgb = async (img) => { const p = await pixels(img.data); return (x, y) => { const i = (y * p.width + x) * 4; return [p.data[i], p.data[i + 1], p.data[i + 2]] } }
  const diff = (a, b, x0, y0, x1, y1) => { let d = 0, c = 0; for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { const p = a(x, y), q = b(x, y); d += Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]); c++ } return d / c / 3 }
  // A flag: a plane facing the viewer, pinned on its left edge.
  await app.call('new_canvas', { width: 800, height: 600, background: '#20242a' })
  const flag = await app.call('add_3d_object', { shape: 'plane', x: 360, y: 260, width: 320, height: 200, color: '#c0392b', finish: 'matte' })
  const f = await app.call('cloth', { object: flag.id, preset: 'flag', duration: 2 })
  assert.equal(f.remodelled, true, 'the plane became a grid')
  assert.equal(f.points, 41 * 41, `a 40 × 40 grid (${f.points})`)
  assert.equal(f.pinned, 41, `the left edge is held (${f.pinned})`)
  assert.ok(f.furthest_px > 30, `the flag moved (${f.furthest_px} px)`)
  const fps = (await app.call('get_canvas_info')).timeline?.fps ?? f.fps
  assert.equal(f.frames, Math.round(2 * fps) + 1)
  const a = await rgb(await app.call('get_canvas_image', { max_size: 800, time: 0 }))
  const b = await rgb(await app.call('get_canvas_image', { max_size: 800, time: 1.2 }))
  const c = await rgb(await app.call('get_canvas_image', { max_size: 800, time: 1.9 }))
  const moved = diff(a, b, 220, 140, 540, 380), still = diff(a, b, 203, 175, 207, 345), waving = diff(b, c, 220, 140, 540, 380)
  assert.ok(moved > 8, `the flag's body moves (${moved.toFixed(1)} levels)`)
  assert.ok(still < moved / 3, `the pinned edge stays (${still.toFixed(1)} vs ${moved.toFixed(1)})`)
  assert.ok(waving > 3, `it keeps waving (${waving.toFixed(1)} between 1.2 s and 1.9 s)`)
  await app.call('undo')
  const back = (await app.call('get_canvas_info')).objects_3d.find((o) => o.id === flag.id)
  assert.equal(back.shape, 'plane', 'one undo gives the plane back')
  // A drape: a level sheet above a box falls onto it and hangs over its sides.
  await app.call('new_canvas', { width: 800, height: 600, background: '#20242a' })
  // add_3d_object tips new objects for a three-quarter look: these stand square, so the box top is level.
  const flat = { x: 0, y: 0, z: 0 }
  await app.call('add_3d_object', { shape: 'cube', x: 400, y: 400, size: 200, color: '#9a9a9a', finish: 'matte', rotation: flat })
  const sheet = await app.call('add_3d_object', { shape: 'plane', x: 400, y: 220, width: 320, height: 320, rotation: { x: 90, y: 0, z: 0 }, color: '#2e6fd0', finish: 'matte' })
  const d = await app.call('cloth', { object: sheet.id, preset: 'drape', duration: 2.5 })
  assert.ok(d.colliders === 1, `the box is a collider (${d.colliders})`)
  const d0 = await rgb(await app.call('get_canvas_image', { max_size: 800, time: 0 }))
  const d1 = await rgb(await app.call('get_canvas_image', { max_size: 800, time: 2.5 }))
  const blue = (p) => p[2] > p[0] + 40
  assert.ok(!blue(d0(400, 340)), 'at the start the box front shows grey')
  assert.ok(blue(d1(400, 330)), `at the end the cloth covers the box top front (${d1(400, 330)})`)
  let below = 0
  for (let x = 250; x < 550; x += 4) for (let y = 540; y < 600; y += 4) if (blue(d1(x, y))) below++
  assert.ok(below < 5, `the cloth didn't fall through to the bottom (${below} blue samples)`)
  const cleared = await app.call('cloth', { object: sheet.id, clear: true })
  assert.equal(cleared.cleared, true)
  // A balloon: a sphere inflated by pressure drops onto a floor and stays whole.
  await app.call('new_canvas', { width: 800, height: 600, background: '#20242a' })
  await app.call('add_3d_object', { shape: 'cube', x: 400, y: 520, width: 700, height: 20, depth: 400, color: '#777777', rotation: { x: 0, y: 0, z: 0 } })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 400, y: 200, size: 160, color: '#e0a030', rotation: { x: 0, y: 0, z: 0 } })
  const bl = await app.call('cloth', { object: ball.id, preset: 'balloon', duration: 2 })
  assert.equal(bl.kind, 'soft')
  assert.ok(bl.furthest_px > 100 && bl.furthest_px < 600, `the balloon fell to the floor (${bl.furthest_px} px): ${JSON.stringify(bl)}`)
  // At the end it rests on the floor, in view.
  const b1 = await rgb(await app.call('get_canvas_image', { max_size: 800, time: 2 }))
  const orange = (p) => p[0] > p[2] + 60 && p[1] > p[2] + 20
  let onScreen = 0
  for (let x = 200; x < 600; x += 4) for (let y = 250; y < 600; y += 4) if (orange(b1(x, y))) onScreen++
  assert.ok(onScreen > 200, `the balloon is still in view (${onScreen} orange samples)`)
  const e = await app.call('cloth', { object: 'nope' }).then(() => 'ran', (x) => x.message)
  assert.match(e, /no 3D object "nope"/, e)
  return `flag ${f.sim_ms} ms (${f.points} points, moved ${moved.toFixed(1)} / pin ${still.toFixed(1)}), drape ${d.sim_ms} ms, balloon ${bl.sim_ms} ms ${bl.points} points`
})

check('phase 7 goal: a 1024 px path-traced icon in under 5 s, denoised natively, cleaner than 256 samples with the GPU denoise', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 1024, height: 1024, background: '#efe9df' })
  await app.call('add_3d_object', { shape: 'cube', x: 330, y: 560, size: 300, color: '#d9604a', finish: 'soft-plastic' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 640, y: 520, size: 280, color: '#ffffff' })
  await app.call('set_material', { ids: [ball.id], preset: 'clear-glass' })
  await app.call('add_3d_object', { shape: 'cylinder', x: 520, y: 760, size: 220, color: '#b8bcc4', finish: 'satin-metal' })
  await app.call('set_3d_render', { quality: 'path', samples: 32 })
  const dir = join(root, '.test', 'actual', 'phase7')
  // The goal is what the computer can do. Balanced rests between slices on purpose, and has a limit of its own.
  const { mode } = await app.call('power_3d', {})
  await app.call('power_3d', { mode: 'full' })
  try {
    await app.call('render_3d', { samples: 16, passes: ['beauty'], layers: false, folder: join(dir, 'warm'), wait_seconds: 300 })
    const fast = await app.call('render_3d', { samples: 64, passes: ['beauty'], layers: false, folder: join(dir, 'native-64'), wait_seconds: 300 })
    const status = await page.evaluate('window.sxpaint.nativeStatus()')
    // With Open Image Denoise installed it runs by default; the built-in filter stays a choice.
    assert.equal(fast.denoise?.engine, status.info.oidn ? 'oidn' : 'built-in')
    const own = await app.call('render_3d', { samples: 64, denoiser: 'built-in', passes: ['beauty'], layers: false, folder: join(dir, 'built-in-64'), wait_seconds: 300 })
    assert.equal(own.denoise?.engine, 'built-in')
    await page.evaluate('window.__sxpaintTest.native.denoise = false')
    const slow = await app.call('render_3d', { samples: 256, passes: ['beauty'], layers: false, folder: join(dir, 'gpu-256'), wait_seconds: 300 })
    assert.ok(fast.denoise, 'the 64-sample render is denoised in the native core')
    assert.equal(slow.denoise, undefined, 'the 256-sample one keeps the GPU denoise')
    // Grain on the cube's front face, where the light is smooth.
    const g64 = await grain(readFileSync(fast.outputs[0].file), 170, 470, 140, 220)
    const g256 = await grain(readFileSync(slow.outputs[0].file), 170, 470, 140, 220)
    assert.ok(g64 < g256, `native 64 samples should be cleaner than GPU 256: grain ${g64.toFixed(2)} vs ${g256.toFixed(2)}`)
    assert.ok(fast.seconds < 5, `64 samples took ${fast.seconds} s; the target is 5 s`)
    await page.evaluate('window.__sxpaintTest.native.denoise = true')
    await app.call('power_3d', { mode: 'balanced' })
    const calm = await app.call('render_3d', { samples: 64, passes: ['beauty'], layers: false, folder: join(dir, 'balanced-64'), wait_seconds: 300 })
    assert.ok(calm.seconds < 7, `64 samples in Balanced took ${calm.seconds} s; the limit is 7 s`)
    const gOwn = await grain(readFileSync(own.outputs[0].file), 170, 470, 140, 220)
    // 0.40 is what 256 samples and the GPU denoise left with the first path tracer.
    assert.ok(gOwn < 0.35, `the built-in filter at 64 samples should be clean too: ${gOwn.toFixed(2)}, 256 on the GPU ${g256.toFixed(2)}`)
    return `64 samples + ${fast.denoise.engine} (${fast.denoise.ms} ms) in ${fast.seconds} s (Balanced ${calm.seconds} s), grain ${g64.toFixed(2)}; built-in (${own.denoise.ms} ms) ${own.seconds} s, grain ${gOwn.toFixed(2)}; 256 GPU samples ${slow.seconds} s, grain ${g256.toFixed(2)}`
  } finally {
    await page.evaluate('window.__sxpaintTest.native.denoise = true')
    await app.call('power_3d', { mode })
  }
})

check('path tracing: half-clear objects are as see-through as in the high-quality view, with and without glass beside them', async (app) => {
  await app.call('new_canvas', { width: 384, height: 256, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 120, y: 128, size: 150, color: '#f4f4f4' })
  const dir = join(root, '.test', 'actual', 'half-clear')
  /** Mean of the picture's middle of the cube: red, green, blue, coverage (0 to 1), and how grainy the coverage is. */
  const look = async (name, opts) => {
    const res = await app.call('render_3d', { passes: ['beauty'], layers: false, folder: join(dir, name), wait_seconds: 120, ...opts })
    const { data, info } = await sharp(readFileSync(res.outputs[0].file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const sum = [0, 0, 0, 0]
    let square = 0, n = 0
    for (let y = 112; y < 144; y++) for (let x = 104; x < 136; x++, n++) {
      const i = (y * info.width + x) * 4
      for (let k = 0; k < 4; k++) sum[k] += data[i + k] / 255
      square += (data[i + 3] / 255) ** 2
    }
    const mean = sum.map((v) => v / n)
    return { mean, grain: Math.sqrt(Math.max(0, square / n - mean[3] ** 2)) }
  }
  const seen = []
  // Its own shadow lies on the canvas behind it, and would count as coverage.
  await app.call('set_3d_lighting', { shadows: false })
  for (const glass of [false, true]) {
    if (glass) {
      const ball = await app.call('add_3d_object', { shape: 'sphere', x: 300, y: 128, size: 110, color: '#ffffff' })
      await app.call('set_material', { ids: [ball.id], preset: 'clear-glass' })
    }
    for (const opacity of [0.25, 0.6]) {
      await app.call('update_3d_object', { id: cube.id, opacity })
      const path = await look(`path-${glass}-${opacity}`, { engine: 'path', samples: 64 })
      const high = await look(`high-${glass}-${opacity}`, { engine: 'high' })
      assert.ok(Math.abs(path.mean[3] - opacity) < 0.03, `opacity ${opacity}${glass ? ' beside glass' : ''} path traced to ${path.mean[3].toFixed(3)}`)
      assert.ok(path.grain < 0.02, `the coverage is grainy: ${path.grain.toFixed(3)}`)
      for (let k = 0; k < 3; k++) assert.ok(Math.abs(path.mean[k] - high.mean[k]) < 0.1, `its colour is far from the high-quality view's: ${path.mean.map((v) => v.toFixed(2))} and ${high.mean.map((v) => v.toFixed(2))}`)
      seen.push(path.mean[3].toFixed(3))
    }
  }
  await app.call('set_3d_lighting', { shadows: true })
  // A region is the same part of the whole picture, denoised too.
  const pixels = async (name, more) => {
    const r = await app.call('render_3d', { engine: 'path', samples: 64, passes: ['beauty'], layers: false, folder: join(dir, name), wait_seconds: 120, ...more })
    return sharp(readFileSync(r.outputs[0].file)).ensureAlpha().raw().toBuffer()
  }
  const whole = await pixels('whole', {}), part = await pixels('part', { region: { x: 100, y: 40, w: 240, h: 160 } })
  let off = 0
  for (let y = 44; y < 196; y++) for (let x = 104; x < 336; x++) for (let k = 0; k < 4; k++) off += Math.abs(whole[(y * 384 + x) * 4 + k] - part[(y * 384 + x) * 4 + k])
  off /= 152 * 232 * 4
  assert.ok(off < 4, `a region differs from the whole picture by ${off.toFixed(1)} of 255 on average`)
  return `0.25 and 0.6 come out at ${seen.slice(0, 2).join(' and ')}, beside glass ${seen.slice(2).join(' and ')}; a region is ${off.toFixed(1)} off the whole`
})

/** Waits up to 5 s for a page expression to be true. */
async function until(page, expr) {
  for (let i = 0; i < 100; i++) {
    if (await page.evaluate(expr)) return
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.fail(`timed out waiting for ${expr}`)
}

check('material nodes: a graph from MCP bakes onto the object, the editor shows it, and edits are one undo step', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 300, color: '#888888', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } })
  const plain = await image(app)
  // A checker through a red-to-blue ramp: the face must show both colours.
  const graph = {
    nodes: [
      { id: 'c', type: 'checker', params: { scale: 2 } },
      { id: 'r', type: 'ramp', params: { stops: ['#d0302a', '#2a50d0'] } },
      { id: 'out', type: 'output' }
    ],
    links: [{ from: 'c', to: 'r' }, { from: 'r', to: 'out', input: 'color' }]
  }
  const set = await app.call('set_material', { ids: [cube.id], material: { nodes: graph } })
  assert.equal(set.objects[0].material.nodes.nodes.length, 3)
  assert.deepEqual(set.objects[0].material.nodes.links[0], { from: 'c', to: 'r', input: 'fac' })
  const png = await image(app)
  const a = await boxColour(png, 0.36, 0.36, 0.48, 0.48)
  const b = await boxColour(png, 0.52, 0.36, 0.64, 0.48)
  const red = (c) => c[0] > c[2] + 40, blue = (c) => c[2] > c[0] + 40
  assert.ok((red(a) && blue(b)) || (blue(a) && red(b)), `the face should show red and blue squares: ${a.map(Math.round)} / ${b.map(Math.round)}`)
  assert.notDeepEqual(png, plain)
  await expectBridgeError(app.call('set_material', { ids: [cube.id], material: { nodes: { nodes: [{ type: 'noise' }], links: [] } } }), /exactly one output/)
  await expectBridgeError(
    app.call('set_material', { ids: [cube.id], material: { nodes: { nodes: [{ id: 'a', type: 'invert' }, { id: 'b', type: 'invert' }, { type: 'output' }], links: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] } } }),
    /loop/
  )
  // A library graph, then the editor on it.
  await app.call('set_material', { ids: [cube.id], preset: 'veined-marble' })
  const marble = await image(app)
  const face = await boxBrightness(marble, 0.3, 0.3, 0.7, 0.7)
  assert.ok(face > 150, `veined marble reads light: ${face.toFixed(0)}`)
  await page.evaluate(`window.__sxpaintTest.three.setState({ selectedId: ${JSON.stringify(cube.id)}, picked: [] })`)
  await page.evaluate(`window.__sxpaintTest.run('3d.node-editor')`)
  await until(page, `document.querySelectorAll('.nodes__node').length > 0`)
  const boxes = await page.evaluate(`document.querySelectorAll('.nodes__node').length`)
  assert.equal(boxes, 7, 'the marble graph has seven nodes')
  const wires = await page.evaluate(`document.querySelectorAll('.nodes__wire').length`)
  assert.equal(wires, 6)
  // Previews are drawn: the wave node's isn't one flat colour.
  const spread = await page.evaluate(`(() => {
    const c = document.querySelector('[data-node-id="veins"] canvas')
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    let lo = 255, hi = 0
    for (let i = 0; i < d.length; i += 4) { lo = Math.min(lo, d[i]); hi = Math.max(hi, d[i]) }
    return hi - lo
  })()`)
  assert.ok(spread > 60, `the wave preview shows a pattern (spread ${spread})`)
  // Deleting a node is one undo step; undo brings it and its wires back.
  const nodeIds = `(() => { const l = window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d'); return l.scene.objects.find((o) => o.id === ${JSON.stringify(cube.id)}).material.nodes.nodes.map((n) => n.id) })()`
  const steps = await page.evaluate('window.__sxpaintTest.editor.history.index')
  await page.evaluate(`document.querySelector('[data-node-id="push"] .nodes__remove').click()`)
  await until(page, `document.querySelectorAll('.nodes__node').length === 6`)
  assert.equal((await page.evaluate(nodeIds)).includes('push'), false, 'the node is gone from the material')
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), steps + 1, 'one undo step')
  await app.call('undo', {})
  await until(page, `document.querySelectorAll('.nodes__node').length === 7`)
  assert.equal(await page.evaluate(`document.querySelectorAll('.nodes__wire').length`), 6)
  assert.ok((await page.evaluate(nodeIds)).includes('push'), 'undo brings the node back')
  // A real drag from a node's output dot to an input dot connects them.
  const from = await page.centreOf('[data-node-id="thin"] .nodes__socket--out')
  const to = await page.centreOf('[data-node="output"][data-input="roughness"]')
  await page.drag([[from.x, from.y], [(from.x + to.x) / 2, (from.y + to.y) / 2 + 30], [to.x, to.y]], { screen: true })
  await until(page, `document.querySelectorAll('.nodes__wire').length === 7`)
  const linked = await page.evaluate(`(() => { const l = window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d'); return l.scene.objects.find((o) => o.id === ${JSON.stringify(cube.id)}).material.nodes.links.some((k) => k.from === 'thin' && k.to === 'output' && k.input === 'roughness') })()`)
  assert.ok(linked, 'the dragged wire is a link in the material')
  await page.evaluate(`document.querySelector('[aria-label="Close the node editor"]').click()`)
  // A texture stack opens as the graph it amounts to and looks the same.
  await app.call('set_material', { ids: [cube.id], preset: 'wood' })
  const wood = await image(app)
  await page.evaluate(`window.__sxpaintTest.run('3d.node-editor')`)
  await until(page, `document.querySelectorAll('.nodes__node').length > 0`)
  const asNodes = await image(app)
  const converted = await page.evaluate(`(() => { const l = window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d'); const m = l.scene.objects.find((o) => o.id === ${JSON.stringify(cube.id)}).material; return { nodes: m.nodes?.nodes.length ?? 0, textures: m.textures?.length ?? 0 } })()`)
  assert.ok(converted.nodes >= 4 && converted.textures === 0, `opening the editor turns the stack into a graph: ${JSON.stringify(converted)}`)
  const w1 = await boxColour(wood, 0.3, 0.3, 0.7, 0.7), w2 = await boxColour(asNodes, 0.3, 0.3, 0.7, 0.7)
  const diff = Math.max(...w1.map((v, i) => Math.abs(v - w2[i])))
  assert.ok(diff < 6, `wood as nodes should look like wood as textures: ${w1.map(Math.round)} vs ${w2.map(Math.round)}`)
  await page.evaluate(`document.querySelector('[aria-label="Close the node editor"]').click()`)
  return `checker graph shows ${a.map(Math.round)} / ${b.map(Math.round)}; marble editor ${boxes} nodes, ${wires} wires, preview spread ${spread}; wood stack vs graph differ by ${diff.toFixed(1)}`
})

check('material nodes on the shape: worn paint wears at the edges, and an image node loads a file and saves with the document', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 300, color: '#888888', finish: 'matte' })
  await app.call('set_material', { ids: [cube.id], preset: 'worn-paint' })
  // On the cube: mostly red paint, with grey steel where it wore through (the edges), and not everywhere.
  const { data, width, height } = await pixels(await image(app))
  let red = 0, steel = 0
  for (let y = Math.floor(height * 0.25); y < height * 0.75; y++) {
    for (let x = Math.floor(width * 0.25); x < width * 0.75; x++) {
      const i = (y * width + x) * 4
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]]
      if (r > g + 50 && r > b + 50) red++
      else if (Math.abs(r - g) < 20 && Math.abs(g - b) < 20 && r > 60 && r < 235) steel++
    }
  }
  const share = steel / (red + steel)
  assert.ok(red > steel, `paint should cover most of the cube: red ${red}, steel ${steel}`)
  assert.ok(share > 0.01 && share < 0.4, `the paint should wear through on the edges only: ${(share * 100).toFixed(1)}% steel`)
  // An image node from a file: blue on the left half of the picture, yellow on the right.
  const sharp = (await import('node:module')).createRequire(join(root, 'package.json'))('sharp')
  const px = Buffer.alloc(64 * 64 * 3)
  for (let i = 0; i < 64 * 64; i++) px.set(i % 64 < 32 ? [40, 70, 200] : [235, 200, 40], i * 3)
  const file = work('node-picture.png')
  writeFileSync(file, await sharp(px, { raw: { width: 64, height: 64, channels: 3 } }).png().toBuffer())
  const set = await app.call('set_material', {
    ids: [cube.id],
    material: { nodes: { nodes: [{ id: 'pic', type: 'image', params: { file } }, { id: 'out', type: 'output' }], links: [{ from: 'pic', to: 'out', input: 'color' }] } }
  })
  const picture = set.objects[0].material.nodes.nodes[0].params.picture
  assert.match(picture, /^p[0-9a-z]+$/, 'the file became a stored picture')
  assert.equal(set.objects[0].material.textures, undefined)
  const both = async () => {
    const { data: d, width: w, height: h } = await pixels(await image(app))
    let blue = 0, yellow = 0
    for (let i = 0; i < w * h; i++) {
      const [r, g, b] = [d[i * 4], d[i * 4 + 1], d[i * 4 + 2]]
      if (b > r + 60) blue++
      if (r > b + 60 && g > b + 60) yellow++
    }
    return { blue, yellow }
  }
  const before = await both()
  assert.ok(before.blue > 500 && before.yellow > 500, `the picture shows on the cube: ${JSON.stringify(before)}`)
  await expectBridgeError(
    app.call('set_material', { ids: [cube.id], material: { nodes: { nodes: [{ type: 'image', params: { file: work('missing.png') } }, { type: 'output' }] } } }),
    /Couldn't read .*missing\.png/
  )
  const doc = work('node-picture.sxp')
  await app.call('save_image', { path: doc })
  await app.call('open_image', { path: doc, discard_unsaved: true })
  const after = await both()
  assert.ok(after.blue > 500 && after.yellow > 500, `the picture comes back with the document: ${JSON.stringify(after)}`)
  return `worn paint: ${(share * 100).toFixed(1)}% steel on the cube; image node ${JSON.stringify(before)}, after reopening ${JSON.stringify(after)}`
})

check('material from words and from a photo: set_material describe and photo, the panel, one undo step each', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 300, color: '#888888', finish: 'matte' })
  const look = async (describe) => app.call('set_material', { ids: [cube.id], describe })

  // Words: the noun picks the material, colours and describing words change it, and what wasn't known comes back.
  const steel = await look('dark brushed steel')
  assert.equal(steel.objects[0].finish, 'satin-metal')
  assert.ok(steel.objects[0].material.anisotropy > 0.5, `brushed: ${JSON.stringify(steel.objects[0].material)}`)
  assert.deepEqual(steel.described.ignored, [])
  assert.ok(steel.described.understood.includes('dark'))
  const paint = await look('worn blue paint')
  assert.equal(paint.described.from, 'worn-paint')
  const painted = await boxColour(await image(app), 0.3, 0.3, 0.7, 0.7)
  assert.ok(painted[2] > painted[0] + 40, `worn blue paint shows blue: ${painted.map(Math.round)}`)
  const glass = await look('frosted green glass zorbly')
  assert.equal(glass.objects[0].finish, 'glass')
  assert.deepEqual(glass.described.ignored, ['zorbly'])
  const tint = glass.objects[0].material.attenuationColor
  assert.ok(parseInt(tint.slice(3, 5), 16) > parseInt(tint.slice(1, 3), 16), `green glass is tinted green: ${tint}`)

  // A photo: red bricks with light mortar, lit from the left. It becomes a two-picture graph in its colours.
  const sharp = (await import('node:module')).createRequire(join(root, 'package.json'))('sharp')
  const W = 320, H = 240
  const px = Buffer.alloc(W * H * 3)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const row = Math.floor(y / 30), bx = (x + (row % 2) * 30) % 60
      const mortar = y % 30 < 4 || bx < 4
      const lit = 0.45 + 0.55 * (x / W)
      const c = mortar ? [205, 200, 190] : [150 + ((x * 7 + y * 13) % 23), 62, 44]
      px.set(c.map((v) => Math.round(v * lit)), (y * W + x) * 3)
    }
  }
  const file = work('bricks.png')
  writeFileSync(file, await sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer())
  const page = await app.page()
  const undoSteps = async () => page.evaluate('window.__sxpaintTest.editor.history.index')
  const before = await undoSteps()
  const made = await app.call('set_material', { ids: [cube.id], photo: file, describe: 'matte', photo_repeat: 2 })
  const g = made.objects[0].material.nodes
  const images = g.nodes.filter((n) => n.type === 'image')
  assert.equal(images.length, 2, 'a colour picture and a relief picture')
  assert.ok(images.every((n) => /^p[0-9a-z]+$/.test(n.params.picture) && n.params.repeat === 2))
  const [r, gg, b] = [1, 3, 5].map((i) => parseInt(made.objects[0].color.slice(i, i + 2), 16))
  assert.ok(r > gg + 30 && r > b + 30, `the material takes the bricks' colour: ${made.objects[0].color}`)
  const shot = await image(app)
  const face = await boxColour(shot, 0.3, 0.3, 0.7, 0.7)
  assert.ok(face[0] > face[2] + 30, `the cube shows the bricks: ${face.map(Math.round)}`)
  // The mortar lines show as a pattern, not one flat colour.
  const { data, width, height } = await pixels(shot)
  let light = 0, dark = 0
  for (let y = Math.floor(height * 0.3); y < height * 0.7; y++) for (let x = Math.floor(width * 0.3); x < width * 0.7; x++) {
    const i = (y * width + x) * 4
    if (data[i + 1] > data[i] - 30 && data[i + 1] > 120) light++
    else if (data[i] > data[i + 1] + 50) dark++
  }
  assert.ok(light > 200 && dark > light, `bricks and mortar both show: ${dark} brick, ${light} mortar pixels`)
  assert.equal(await undoSteps(), before + 1, 'the photo is one undo step')
  await app.call('undo')
  const back = await page.evaluate(materialOf(cube.id))
  assert.ok(!back?.nodes?.nodes?.some((n) => n.type === 'image'), 'undo takes the photo off')
  assert.equal(back?.attenuationColor, tint, 'and puts the green glass back')

  // From a 2D layer instead of a file.
  await app.call('add_layer', { name: 'Swatch' })
  await app.call('draw_shapes', { shapes: [{ type: 'rect', x: 20, y: 20, width: 160, height: 160, fill: '#2f6a3a' }, { type: 'rect', x: 60, y: 60, width: 30, height: 30, fill: '#cfe3b0' }, { type: 'rect', x: 120, y: 110, width: 40, height: 40, fill: '#cfe3b0' }] })
  const info = await app.call('get_canvas_info')
  const swatch = info.layers.find((l) => l.name === 'Swatch')
  const fromLayer = await app.call('set_material', { ids: [cube.id], photo_layer: swatch.id })
  assert.ok(parseInt(fromLayer.objects[0].color.slice(3, 5), 16) > parseInt(fromLayer.objects[0].color.slice(1, 3), 16), `from the green swatch: ${fromLayer.objects[0].color}`)
  await expectBridgeError(app.call('set_material', { ids: [cube.id], photo: work('missing.png') }), /Couldn't read .*missing\.png/)

  // The panel: type words, press Make. The 3D layer is the active one again, its panel open.
  await app.call('update_layer', { layer: info.layers.find((l) => l.kind === '3d').id, select: true })
  await page.evaluate(`(() => { const u = window.__sxpaintTest.ui; u.setState({ collapsed: { ...u.getState().collapsed, '3d': false } }) })()`)
  await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'select', selectedId: ${JSON.stringify(cube.id)}, picked: [] }) })()`)
  await until(page, `!!document.querySelector('[aria-label="Describe a material in words"]')`)
  await page.evaluate(`document.querySelector('[aria-label="Describe a material in words"]').scrollIntoView({ block: 'center' })`)
  const box = await page.centreOf('[aria-label="Describe a material in words"]')
  await page.click(box.x, box.y, { screen: true })
  await page.send('Input.insertText', { text: 'polished gold' })
  await page.key('Enter')
  await until(page, `window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d').scene.objects.find((o) => o.id === ${JSON.stringify(cube.id)}).finish === 'polished-metal'`)
  const typed = (await app.call('get_canvas_info')).objects_3d.find((o) => o.id === cube.id)
  assert.equal(typed.finish, 'polished-metal', `the panel made gold: ${JSON.stringify(typed)}`)
  return `steel ${JSON.stringify(steel.described.understood)}; worn blue paint ${painted.map(Math.round)}; photo ${made.objects[0].color}, ${dark} brick / ${light} mortar px; layer ${fromLayer.objects[0].color}; panel ${typed.finish}`
})

/** The material of an object on the first 3D layer, as the page holds it. */
const materialOf = (id) => `(() => { const l = window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d'); return l.scene.objects.find((o) => o.id === ${JSON.stringify(id)}).material })()`

/** Opens the node editor on an object and waits for its boxes. */
async function openNodes(page, id) {
  await page.evaluate(`window.__sxpaintTest.three.setState({ selectedId: ${JSON.stringify(id)}, picked: [] })`)
  await page.evaluate(`window.__sxpaintTest.run('3d.node-editor')`)
  await until(page, `document.querySelectorAll('.nodes__node').length > 0`)
}

/** The editor's zoom (1 = graph pixels are screen pixels). */
const zoomOf = async (page) => Number(await page.evaluate(`document.querySelector('.nodes__area').dataset.zoom`))

check('material nodes editor: box select, copy and paste, duplicate, zoom with a real wire drag, live scrubbing as one undo step', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 300, color: '#888888', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } })
  await app.call('set_material', { ids: [cube.id], preset: 'veined-marble' })
  await openNodes(page, cube.id)
  const count = () => page.evaluate(`document.querySelectorAll('.nodes__node, .nodes__dot').length`)
  const steps = () => page.evaluate('window.__sxpaintTest.editor.history.index')
  // Home frames every node inside the area.
  const area = await page.evaluate(`(() => { const r = document.querySelector('.nodes__area').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } })()`)
  await page.click(area.left + 4, area.top + 4, { screen: true })
  await page.key('Home')
  await new Promise((r) => setTimeout(r, 100))
  const inside = await page.evaluate(`(() => { const a = document.querySelector('.nodes__area').getBoundingClientRect(); return [...document.querySelectorAll('.nodes__node')].every((n) => { const r = n.getBoundingClientRect(); return r.left >= a.left - 1 && r.right <= a.right + 1 && r.top >= a.top - 1 && r.bottom <= a.bottom + 1 }) })()`)
  assert.ok(inside, 'Home frames every node in the view')
  const z0 = await zoomOf(page)
  // Box select: Shift-drag from an empty corner to the middle picks what the rectangle touches.
  const from = { x: area.left + 6, y: area.top + 6 }
  const to = { x: (area.left + area.right) / 2, y: (area.top + area.bottom) / 2 }
  assert.ok(await page.evaluate(`document.elementFromPoint(${from.x}, ${from.y}).classList.contains('nodes__area')`), 'the corner is empty background')
  await page.drag([[from.x, from.y], [(from.x + to.x) / 2, (from.y + to.y) / 2], [to.x, to.y]], { screen: true, modifiers: ['shift'] })
  const expected = await page.evaluate(`[...document.querySelectorAll('.nodes__node')].filter((n) => { const r = n.getBoundingClientRect(); return r.left < ${to.x} && r.right > ${from.x} && r.top < ${to.y} && r.bottom > ${from.y} }).map((n) => n.dataset.nodeId).sort()`)
  const picked = await page.evaluate(`[...document.querySelectorAll('.nodes__node.is-selected')].map((n) => n.dataset.nodeId).sort()`)
  assert.ok(expected.length >= 2, `the rectangle should touch some nodes: ${expected}`)
  assert.deepEqual(picked, expected, 'box select picks what the rectangle touches')
  // Copy and paste: the selection (less the output) comes back with the links between its nodes, as one undo step.
  const before = await count()
  const h0 = await steps()
  const g0 = await page.evaluate(materialOf(cube.id))
  await page.key('c', { modifiers: ['ctrl'] })
  await page.key('v', { modifiers: ['ctrl'] })
  const copied = expected.filter((id) => id !== 'output')
  await until(page, `document.querySelectorAll('.nodes__node, .nodes__dot').length === ${before + copied.length}`)
  assert.equal(await steps(), h0 + 1, 'paste is one undo step')
  const g1 = (await page.evaluate(materialOf(cube.id))).nodes
  const innerLinks = g0.nodes.links.filter((l) => copied.includes(l.from) && copied.includes(l.to)).length
  const fresh = g1.nodes.map((n) => n.id).filter((id) => !g0.nodes.nodes.some((n) => n.id === id))
  assert.equal(fresh.length, copied.length)
  assert.equal(g1.links.filter((l) => fresh.includes(l.from) && fresh.includes(l.to)).length, innerLinks, 'the links between copied nodes come along')
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.nodes__node.is-selected')].map((n) => n.dataset.nodeId).sort()`), [...fresh].sort(), 'the pasted nodes are selected')
  // Shift+D duplicates them again.
  await page.key('D', { code: 'KeyD', modifiers: ['shift'] })
  await until(page, `document.querySelectorAll('.nodes__node, .nodes__dot').length === ${before + 2 * copied.length}`)
  await app.call('undo', {})
  await app.call('undo', {})
  await until(page, `document.querySelectorAll('.nodes__node, .nodes__dot').length === ${before}`)
  // Zoom with the wheel about a point between two sockets, then connect them with a real drag.
  const src = await page.centreOf('[data-node-id="push"] .nodes__socket--out')
  const dst = await page.centreOf('[data-node="output"][data-input="metalness"]')
  const mid = { x: Math.round((src.x + dst.x) / 2), y: Math.round((src.y + dst.y) / 2) }
  const headBefore = await page.centreOf('[data-node-id="push"] .nodes__head')
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mid.x, y: mid.y, deltaX: 0, deltaY: -100 })
  await new Promise((r) => setTimeout(r, 150))
  const z1 = await zoomOf(page)
  assert.ok(Math.abs(z1 - z0 * Math.exp(0.15)) < 0.011, `the wheel zooms in: ${z0} to ${z1}`)
  const width = await page.evaluate(`document.querySelector('[data-node-id="push"]').getBoundingClientRect().width`)
  assert.ok(Math.abs(width - 184 * z1) < 1.5, `boxes scale with the zoom: ${width.toFixed(1)} px at ${z1}`)
  const headAfter = await page.centreOf('[data-node-id="push"] .nodes__head')
  const k = z1 / z0
  const want = { x: mid.x + (headBefore.x - mid.x) * k, y: mid.y + (headBefore.y - mid.y) * k }
  assert.ok(Math.hypot(headAfter.x - want.x, headAfter.y - want.y) < 2.5, `zoom is about the pointer: ${JSON.stringify(headAfter)} vs ${JSON.stringify(want)}`)
  const a = await page.centreOf('[data-node-id="push"] .nodes__socket--out')
  const b = await page.centreOf('[data-node="output"][data-input="metalness"]')
  await page.drag([[a.x, a.y], [(a.x + b.x) / 2, (a.y + b.y) / 2 + 20], [b.x, b.y]], { screen: true })
  await until(page, `!!document.querySelector('[data-link="push>output.metalness"]')`)
  const linkedNow = (await page.evaluate(materialOf(cube.id))).nodes.links.some((l) => l.from === 'push' && l.to === 'output' && l.input === 'metalness')
  assert.ok(linkedNow, 'the wire dragged while zoomed is a link in the material')
  // The drawn wire ends on the sockets at this zoom.
  const ends = await page.evaluate(`(() => {
    const p = document.querySelector('[data-link="push>output.metalness"]')
    const m = p.getScreenCTM(), s = p.getPointAtLength(0), e = p.getPointAtLength(p.getTotalLength())
    const t = (q) => ({ x: m.a * q.x + m.c * q.y + m.e, y: m.b * q.x + m.d * q.y + m.f })
    return { s: t(s), e: t(e) }
  })()`)
  const offStart = Math.hypot(ends.s.x - a.x, ends.s.y - a.y), offEnd = Math.hypot(ends.e.x - b.x, ends.e.y - b.y)
  assert.ok(offStart < 2.5 && offEnd < 2.5, `the wire meets its sockets: ${offStart.toFixed(1)} px and ${offEnd.toFixed(1)} px off`)
  // Scrubbing a number: the object follows live, and the whole scrub is one undo step.
  const amount = () => page.evaluate(`(${materialOf(cube.id)}).nodes.nodes.find((n) => n.id === 'warp').params.amount`)
  const a0 = await amount()
  const label = await page.centreOf('[data-node-id="warp"] .nodes__scrub')
  const h1 = await steps()
  const img0 = await image(app)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: label.x, y: label.y })
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: label.x, y: label.y, button: 'left', buttons: 1, clickCount: 1 })
  let liveSeen = 0
  const seen = []
  for (let i = 1; i <= 6; i++) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: label.x + i * 25, y: label.y, button: 'left', buttons: 1 })
    await new Promise((r) => setTimeout(r, 120))
    const v = await amount()
    seen.push(v)
    if (v !== a0) liveSeen++
  }
  assert.ok(liveSeen >= 3, `the object's material follows the scrub live: ${seen.join(', ')}`)
  assert.equal(await steps(), h1, 'no undo steps while scrubbing')
  const mid0 = await image(app)
  assert.ok(!isSame(await difference(img0, mid0)), 'the picture changes during the scrub')
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: label.x + 150, y: label.y, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise((r) => setTimeout(r, 100))
  const a1 = await amount()
  assert.notEqual(a1, a0)
  assert.equal(await steps(), h1 + 1, 'one undo step for the whole scrub')
  await app.call('undo', {})
  assert.equal(await amount(), a0, 'undo brings back the value from before the scrub')
  assert.ok(isSame(await difference(img0, await image(app))), 'and the picture from before')
  await page.evaluate(`document.querySelector('[aria-label="Close the node editor"]').click()`)
  return `Home zoom ${z0}; box picked ${picked.length} (${picked.join(', ')}); pasted ${copied.length} nodes with ${innerLinks} links in 1 step; wheel ${z0}→${z1}, wire ends ${offStart.toFixed(1)}/${offEnd.toFixed(1)} px off; scrub ${a0}→${a1} live over ${liveSeen}/6 moves, 1 undo step`
})

check('material nodes groups: per-cell random, position, reroutes, frames and node groups over MCP and in the editor', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 300, color: '#888888', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } })
  // Position: up the cube's front, red at the bottom to blue at the top.
  await app.call('set_material', { ids: [cube.id], material: { nodes: {
    nodes: [{ id: 'p', type: 'position', params: { axis: 'y' } }, { id: 'r', type: 'ramp', params: { stops: ['#d0302a', '#2a50d0'] } }, { id: 'out', type: 'output' }],
    links: [{ from: 'p', to: 'r' }, { from: 'r', to: 'out', input: 'color' }]
  } } })
  const pos = await image(app)
  const top = await boxColour(pos, 0.4, 0.27, 0.6, 0.33), bottom = await boxColour(pos, 0.4, 0.67, 0.73, 0.73)
  assert.ok(top[2] > top[0] + 40 && bottom[0] > bottom[2] + 40, `position y runs up the object: top ${top.map(Math.round)}, bottom ${bottom.map(Math.round)}`)
  // Terrazzo chips, each one colour: Voronoi random per cell through a ramp, the same with the ramp in a group, a reroute and a frame.
  const flat = {
    nodes: [{ id: 'v', type: 'voronoi', params: { scale: 6, mode: 'random', seed: 5 } }, { id: 'r', type: 'ramp', params: { stops: ['#2f3a48', '#d8c9a8', '#a8452c'] } }, { id: 'out', type: 'output' }],
    links: [{ from: 'v', to: 'r' }, { from: 'r', to: 'out', input: 'color' }]
  }
  await app.call('set_material', { ids: [cube.id], material: { nodes: flat } })
  const chips = await image(app)
  const grouped = {
    nodes: [
      { id: 'v', type: 'voronoi', x: 20, y: 80, params: { scale: 6, mode: 'random', seed: 5 } },
      { id: 'dot', type: 'reroute', x: 230, y: 100 },
      { id: 'g', type: 'group', x: 300, y: 60, params: { group: 'chips' } },
      { id: 'out', type: 'output', x: 520, y: 60 }
    ],
    links: [{ from: 'v', to: 'dot' }, { from: 'dot', to: 'g', input: 'fac' }, { from: 'g', to: 'out', input: 'color' }],
    frames: [{ id: 'f1', label: 'Pattern', nodes: ['v', 'dot'] }],
    groups: [{
      id: 'chips', name: 'Chip colours',
      nodes: [{ id: 'in', type: 'group_input', params: { name: 'fac' } }, { id: 'r', type: 'ramp', params: { stops: ['#2f3a48', '#d8c9a8', '#a8452c'] } }, { id: 'res', type: 'group_output' }],
      links: [{ from: 'in', to: 'r' }, { from: 'r', to: 'res' }]
    }]
  }
  const set = await app.call('set_material', { ids: [cube.id], material: { nodes: grouped } })
  assert.equal(set.objects[0].material.nodes.groups[0].name, 'Chip colours')
  assert.deepEqual(set.objects[0].material.nodes.frames, [{ id: 'f1', label: 'Pattern', nodes: ['v', 'dot'] }])
  const viaGroup = await image(app)
  const same = await difference(chips, viaGroup)
  assert.ok(isSame(same), `the group, reroute and frame change nothing in the picture: ${(same.changed * 100).toFixed(2)}% changed`)
  await expectBridgeError(app.call('set_material', { ids: [cube.id], material: { nodes: { ...grouped, groups: [{ ...grouped.groups[0], nodes: [...grouped.groups[0].nodes, { id: 'me', type: 'group', params: { group: 'chips' } }] }] } } }), /holds itself/)
  await expectBridgeError(app.call('set_material', { ids: [cube.id], material: { nodes: { ...grouped, links: [...grouped.links.filter((l) => l.to !== 'dot'), { from: 'g', to: 'dot' }] } } }), /loop/)
  // The editor: the frame behind its nodes, the reroute dot, the group node; Tab opens the group, Escape leaves it.
  await openNodes(page, cube.id)
  assert.equal(await page.evaluate(`document.querySelectorAll('.nodes__frame').length`), 1)
  assert.equal(await page.evaluate(`document.querySelector('.nodes__frame-label').textContent`), 'Pattern')
  assert.equal(await page.evaluate(`document.querySelectorAll('.nodes__dot').length`), 1, 'the reroute is a dot')
  // The Voronoi preview: one flat value per cell.
  const cells = await page.evaluate(`(() => {
    const c = document.querySelector('[data-node-id="v"] canvas')
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    const s = new Set()
    for (let i = 0; i < d.length; i += 4) s.add(d[i])
    return s.size
  })()`)
  assert.ok(cells >= 20 && cells <= 40, `the random Voronoi preview has about one value per cell (36 cells): ${cells}`)
  const groupHead = await page.centreOf('[data-node-id="g"] .nodes__head')
  await page.click(groupHead.x, groupHead.y, { screen: true })
  await page.key('Tab', { code: 'Tab' })
  await until(page, `!!document.querySelector('.nodes__group-name')`)
  const inner = await page.evaluate(`[...document.querySelectorAll('.nodes__node')].map((n) => n.dataset.nodeId).sort()`)
  assert.deepEqual(inner, ['in', 'r', 'res'], 'Tab opens the group')
  await page.key('Escape', { code: 'Escape' })
  await until(page, `!document.querySelector('.nodes__group-name') && !!document.querySelector('[data-node-id="g"]')`)
  // Frame drag: the label moves its nodes, one undo step.
  const vx = (await page.evaluate(materialOf(cube.id))).nodes.nodes.find((n) => n.id === 'v').x
  const lab = await page.centreOf('.nodes__frame-label')
  const h0 = await page.evaluate('window.__sxpaintTest.editor.history.index')
  await page.drag([[lab.x, lab.y], [lab.x + 20, lab.y], [lab.x + 40, lab.y]], { screen: true })
  await new Promise((r) => setTimeout(r, 100))
  const z = await zoomOf(page)
  const moved = (await page.evaluate(materialOf(cube.id))).nodes.nodes
  assert.ok(Math.abs(moved.find((n) => n.id === 'v').x - (vx + 40 / z)) <= 1, 'the frame moves its nodes')
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), h0 + 1)
  // Ctrl+G groups the selection in place: the same picture; Ctrl+Alt+G opens it back out.
  await page.evaluate(`document.querySelector('[aria-label="Close the node editor"]').click()`)
  await app.call('set_material', { ids: [cube.id], preset: 'veined-marble' })
  const marble = await image(app)
  await openNodes(page, cube.id)
  const e1 = await page.centreOf('[data-node-id="edge"] .nodes__head')
  const e2 = await page.centreOf('[data-node-id="thin"] .nodes__head')
  await page.click(e1.x, e1.y, { screen: true })
  await page.click(e2.x, e2.y, { screen: true, modifiers: ['shift'] })
  await page.key('g', { modifiers: ['ctrl'] })
  await until(page, `(${materialOf(cube.id)}).nodes.groups?.length === 1`)
  const g1 = (await page.evaluate(materialOf(cube.id))).nodes
  assert.ok(!g1.nodes.some((n) => n.id === 'edge' || n.id === 'thin') && g1.nodes.some((n) => n.type === 'group'), 'the two nodes became one group node')
  const groupedMarble = await image(app)
  assert.ok(isSame(await difference(marble, groupedMarble)), 'grouping changes nothing in the picture')
  await page.key('g', { modifiers: ['ctrl', 'alt'] })
  await until(page, `!(${materialOf(cube.id)}).nodes.groups?.length`)
  assert.ok(isSame(await difference(marble, await image(app))), 'ungrouping changes nothing either')
  // Double-clicking a wire puts a reroute on it.
  const mid = await page.evaluate(`(() => {
    const p = document.querySelector('[data-link="ramp>output.color"]')
    const m = p.getScreenCTM(), q = p.getPointAtLength(p.getTotalLength() / 2)
    return { x: m.a * q.x + m.c * q.y + m.e, y: m.b * q.x + m.d * q.y + m.f }
  })()`)
  for (const clickCount of [1, 2]) {
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mid.x, y: mid.y, button: 'left', buttons: 1, clickCount })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mid.x, y: mid.y, button: 'left', buttons: 0, clickCount })
  }
  await until(page, `document.querySelectorAll('.nodes__dot').length === 1`)
  assert.ok(isSame(await difference(marble, await image(app))), 'a reroute changes nothing in the picture')
  await page.evaluate(`document.querySelector('[aria-label="Close the node editor"]').click()`)
  // Groups and frames save with the document.
  await app.call('set_material', { ids: [cube.id], material: { nodes: grouped } })
  const saved = await image(app)
  const doc = work('node-groups.sxp')
  await app.call('save_image', { path: doc })
  await app.call('open_image', { path: doc, discard_unsaved: true })
  const back = await page.evaluate(`(() => { const l = window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d'); return l.scene.objects[0].material.nodes })()`)
  assert.equal(back.groups[0].name, 'Chip colours')
  assert.equal(back.frames[0].label, 'Pattern')
  const reopened = await difference(saved, await image(app))
  assert.ok(isSame(reopened), `the reopened document looks the same: ${(reopened.changed * 100).toFixed(2)}% changed`)
  return `position top ${top.map(Math.round)} / bottom ${bottom.map(Math.round)}; group vs flat ${(same.changed * 100).toFixed(2)}% changed; preview ${cells} cell values; Tab showed ${inner.join(', ')}`
})

check('glass follows scale: a resized, grouped or posed glass ball keeps its tint', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 256, size: 140, color: '#ffffff', finish: 'glass' })
  const set = await app.call('set_material', { ids: [ball.id], preset: 'tinted-glass' })
  assert.equal(set.objects[0].material.attenuationDistance, 160)
  const ref = set.objects[0].material.sizeRef
  assert.ok(Math.abs(ref - 140) < 1, `the reference is the ball's size now: ${ref}`)
  // What the path tracer is handed.
  const traced = () => page.evaluate(`(() => { const l = window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d'); const r = l.scene.pathRig(); const m = r.meshes.find((x) => x.mesh.userData.objectId === ${JSON.stringify(ball.id)}).material; return m.attenuationDistance })()`)
  const near = (a, b) => Math.abs(a - b) < 0.5
  const t0 = await traced()
  assert.ok(near(t0, 160), `at its own size: ${t0}`)
  await app.call('update_3d_object', { id: ball.id, size: 280 })
  const t1 = await traced()
  assert.ok(near(t1, 320), `twice the size, twice as deep: ${t1}`)
  assert.equal((await page.evaluate(materialOf(ball.id))).attenuationDistance, 160, 'the stored value is not rewritten')
  // In a group scaled down by half: back to 160.
  const grp = await app.call('group_3d_objects', { ids: [ball.id], name: 'Glass' })
  await app.call('update_3d_object', { id: grp.id, scale: 0.5 })
  const t2 = await traced()
  assert.ok(near(t2, 160), `a group's scale counts: ${t2}`)
  await app.call('update_3d_object', { id: grp.id, scale: 1 })
  // A posed scale (as a keyframe or a bone sets it while a frame renders): what the mesh shows is what counts.
  const posed = await page.evaluate(`(() => { const l = window.__sxpaintTest.editor.layers.find((x) => x.kind === '3d'); const s = l.scene; const e = s.meshes.get(${JSON.stringify(ball.id)}); const keep = e.mesh.scale.clone(); e.mesh.scale.multiplyScalar(1.5); const m = s.pathRig().meshes.find((x) => x.mesh === e.mesh).material.attenuationDistance; e.mesh.scale.copy(keep); return m })()`)
  assert.ok(near(posed, 480), `a posed scale counts: ${posed}`)
  // In the picture, path traced: the light through the lower middle of the ball (where the floor shows
  // through, the part that carries the tint) is as blue scaled as small; the same 160 px at the big size is deeper.
  await app.call('update_3d_object', { id: ball.id, size: 140 })
  await app.call('set_3d_render', { quality: 'path', samples: 64 })
  const tint = async (size) => {
    const png = await image(app)
    const f = (v) => (256 + v * size) / 512
    const [r, g, b] = await boxColour(png, f(-0.15), f(0.16), f(0.15), f(0.36))
    // The glass soaks up red and green first: how much of them still gets through, against blue.
    return { rgb: [r, g, b], pass: (r + g) / 2 / b }
  }
  const small = await tint(140)
  await app.call('update_3d_object', { id: ball.id, size: 280 })
  const big = await tint(280)
  await app.call('set_material', { ids: [ball.id], material: { attenuationDistance: 160 } })
  const deep = await tint(280)
  assert.ok(Math.abs(big.pass - small.pass) < 0.04 && small.pass - deep.pass > 0.05, `scaled, the tint holds: small ${small.rgb.map(Math.round)}, scaled ${big.rgb.map(Math.round)}, 160 px at the big size ${deep.rgb.map(Math.round)}`)
  await app.call('set_3d_render', { quality: 'high' })
  return `traced attenuation 160 → ${t1.toFixed(1)} (×2) → ${t2.toFixed(1)} (group ½) → ${posed.toFixed(1)} (posed ×1.5); red+green passed against blue: small ${small.pass.toFixed(3)}, scaled ${big.pass.toFixed(3)}, 160 px at the big size ${deep.pass.toFixed(3)}`
})

check('phase 10 goal: a full promo (3D, 2D, motion, audio) ships as mp4 and a web component from one document', async (app) => {
  await app.call('new_canvas', { width: 640, height: 360, background: '#f1ece3' })
  const wav = work('promo120.wav')
  writeFileSync(wav, drumWav(120, 0, 4))
  // 2D: a title (a slot on the web) and a tag that becomes a card in 3D.
  const made = await app.call('batch', { label: 'Promo layout', steps: [
    { method: 'add_layer', params: { name: 'Tag' } },
    { method: 'draw_shapes', params: { shapes: [{ type: 'rect', x: 430, y: 60, width: 150, height: 70, fill: '#1f3b2d' }] } },
    { method: 'add_3d_object', params: { card: '$0.id' } },
    { method: 'add_layer', params: { name: 'Title' } },
    { method: 'draw_text', params: { text: 'Weekly drop', x: 40, y: 50, size: 40, color: '#1f2a24' } }
  ] })
  const card = made.steps[2]
  // 3D: coins pour (physics), and the card swings.
  const pour = await app.call('simulate', { preset: 'coins-pour', count: 12, duration: 4, seed: 2 })
  assert.equal(pour.copies, 12)
  await app.call('animate_layer', { keyframes: [{ object: card.id, property: 'rotation_y', time: 0, value: -20 }, { object: card.id, property: 'rotation_y', time: 2, value: 20 }, { object: card.id, property: 'rotation_y', time: 4, value: -20 }] })
  // Audio: a soundtrack fitted to the timeline.
  await app.call('soundtrack', { path: wav, fit_timeline: true })
  const mp4 = await exportVideo(app, { path: work('promo.mp4') })
  assert.equal(mp4.format, 'mp4')
  assert.equal(mp4.sound, true, 'the mp4 carries the sound')
  const comp = await app.call('export_web_component', { folder: work('promo-web'), name: 'Weekly drop', slots: [{ layer: 'Title', name: 'title' }], poster_time: 3.5 })
  assert.equal(comp.component, 'WeeklyDrop')
  assert.equal(comp.tag, 'weekly-drop')
  assert.equal(comp.video.sound, true)
  for (const f of ['WeeklyDrop.tsx', 'weekly-drop.css', 'weekly-drop.js', 'index.html', 'weekly-drop.mp4', 'weekly-drop.webm', 'weekly-drop-poster.webp', 'weekly-drop-title.png']) {
    assert.ok(existsSync(join(work('promo-web'), f)), `${f} is written`)
  }
  const box = comp.slots[0].box
  assert.ok(Math.abs(box.left - 6) < 1.5 && box.top > 5 && box.top < 16, `the title slot sits where the title is: ${JSON.stringify(box)}`)
  const tsx = readFileSync(join(work('promo-web'), 'WeeklyDrop.tsx'), 'utf8')
  assert.match(tsx, /export default function WeeklyDrop/)
  assert.match(tsx, /prefers-reduced-motion/)
  const js = readFileSync(join(work('promo-web'), 'weekly-drop.js'), 'utf8')
  assert.doesNotThrow(() => new Function(js), 'the custom element script parses')
  assert.match(js, /customElements\.define\('weekly-drop'/)
  // The title is left out of the poster (the slot draws it), the coins and card are in.
  const poster = readFileSync(join(work('promo-web'), 'weekly-drop-poster.webp'))
  const withTitle = await image(app, { time: 3.5, max_size: 640 })
  assert.ok(!isSame(await difference(poster, withTitle)), 'the poster has no title')
  assert.equal((await app.call('get_canvas_info')).layers.find((l) => l.name === 'Title').visible, true, 'the slot layer is shown again after the export')
  return `mp4 ${Math.round(mp4.bytes / 1024)} KB with sound; component ${comp.files.length} files`
})

/** A steady tone as 16-bit mono WAV. */
function toneWav(freq, seconds, gain = 0.5, rate = 22050) {
  const n = Math.round(seconds * rate)
  const pcm = new Int16Array(n)
  for (let i = 0; i < n; i++) pcm[i] = Math.round(gain * 32767 * Math.sin((2 * Math.PI * freq * i) / rate))
  const head = Buffer.alloc(44)
  head.write('RIFF', 0); head.writeUInt32LE(36 + n * 2, 4); head.write('WAVE', 8); head.write('fmt ', 12)
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(n * 2, 40)
  return Buffer.concat([head, Buffer.from(pcm.buffer)])
}

/** Mean colour of the middle of a canvas expression's picture, in the page. */
const MEAN_JS = `(c) => { const d = c.getContext('2d', { willReadFrequently: true }).getImageData(c.width / 4, c.height / 4, c.width / 2, c.height / 2).data; const s = [0, 0, 0]; for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) s[k] += d[i + k]; return s.map((v) => Math.round(v / (d.length / 4))) }`
const isColour = (rgb, want, tol = 60) => rgb.every((v, i) => Math.abs(v - want[i]) <= tol)

check('sequence: clips are cut, trimmed, joined and mixed, edited with a real mouse, saved, and exported with their sound', async (app) => {
  const page = await app.page()
  // A test video made by the app itself: 3 s of red, then green, then blue, with a 440 Hz tone.
  await app.call('new_canvas', { width: 320, height: 180, background: '#ff0000' })
  await app.call('add_layer', { name: 'Green' })
  await app.call('draw_shapes', { shapes: [{ type: 'rect', x: 0, y: 0, width: 320, height: 180, fill: '#00ff00' }] })
  await app.call('animate_layer', { keyframes: [{ property: 'opacity', time: 0, value: 0, easing: 'hold' }, { property: 'opacity', time: 1, value: 1, easing: 'hold' }] })
  await app.call('add_layer', { name: 'Blue' })
  await app.call('draw_shapes', { shapes: [{ type: 'rect', x: 0, y: 0, width: 320, height: 180, fill: '#0000ff' }] })
  await app.call('animate_layer', { keyframes: [{ property: 'opacity', time: 0, value: 0, easing: 'hold' }, { property: 'opacity', time: 2, value: 1, easing: 'hold' }] })
  await app.call('set_timeline', { duration: 3, loop: false })
  writeFileSync(work('a440.wav'), toneWav(440, 3))
  await app.call('soundtrack', { path: work('a440.wav') })
  const made = await exportVideo(app, { path: work('rgb.webm'), format: 'webm' })
  assert.equal(made.sound, true, 'the test video carries its tone')
  const kinds = [[255, 0, 0], [0, 255, 0], [0, 0, 255]], rgb = (await webmFrames(page, work('rgb.webm'))).frames
  assert.equal(rgb.length, 91)
  rgb.forEach((f, i) => assert.ok(isColour(f.rgb, kinds[Math.min(2, Math.floor(i / 30))]), `frame ${i} of the test video: ${f.rgb}`))

  // A new document: a yellow canvas whose animation becomes a clip too (and no soundtrack: the mix would carry it).
  await app.call('new_canvas', { width: 320, height: 180, background: '#ffff00' })
  await app.call('soundtrack', { remove: true })
  await app.call('set_timeline', { duration: 2 })
  writeFileSync(work('a880.wav'), toneWav(880, 2))
  const first = await app.call('edit_sequence', {
    show: true,
    ops: [
      { op: 'add_clip', path: work('rgb.webm') },
      { op: 'add_clip', source: 'document', length: 1 },
      { op: 'add_clip', path: work('a880.wav'), track: 'A1', start: 0.5, volume: 0.5, fade_in: 0.2 }
    ]
  })
  const [video, docClip] = first.tracks.find((t) => t.id === 'V1').clips
  const sound = first.tracks.find((t) => t.id === 'A1').clips[0]
  assert.ok(Math.abs(video.end - 3) < 0.1, `the video is about 3 s long: ${JSON.stringify(video)}`)
  assert.equal(first.media.find((m) => m.kind === 'video').sound, true, 'the video has sound')
  assert.ok(Math.abs(docClip.start - video.end) < 1e-3 && Math.abs(docClip.end - docClip.start - 1) < 1e-3)
  assert.deepEqual([sound.start, sound.end, sound.volume, sound.fade_in], [0.5, 2.5, 0.5, 0.2])
  // Errors say how to fix the call, and change nothing.
  await expectBridgeError(app.call('edit_sequence', { ops: [{ op: 'add_clip', source: 'document', start: 1 }] }), /Start it at .* or later/)
  await expectBridgeError(app.call('edit_sequence', { ops: [{ op: 'trim', clip: video.id, end: 3.5 }] }), /end of its source/)
  await expectBridgeError(app.call('edit_sequence', { ops: [{ op: 'set_transition', clip: sound.id, kind: 'crossfade' }] }), /fade_in and fade_out/)
  assert.equal((await app.call('get_sequence')).tracks[0].clips.length, 2, 'failed calls changed nothing')

  // Split the video at 1.8 s, ripple-delete its second half, and dip to white into the document clip: one undo step.
  const steps0 = await page.evaluate('window.__sxpaintTest.editor.history.index')
  const cut = await app.call('edit_sequence', {
    ops: [
      { op: 'split', time: 1.8, clip: video.id },
      { op: 'remove', clip: '$0', ripple: true },
      { op: 'set_transition', clip: video.id, kind: 'dip-white', duration: 0.4 }
    ]
  })
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), steps0 + 1, 'one call is one undo step')
  const v1 = cut.tracks.find((t) => t.id === 'V1').clips
  assert.deepEqual(v1.map((c) => [c.start, c.end]), [[0, 1.8], [1.8, 2.8]])
  assert.deepEqual([cut.transitions[0].from, cut.transitions[0].to], [1.6, 2])
  const mid = (await app.call('get_sequence', { time: 1.8 })).at
  assert.deepEqual(mid.picture[0].items[1], { fill: '#ffffff', alpha: 1 })
  // What the program shows, frame-exact.
  const prog = async (t) => page.evaluate(`(async () => (${MEAN_JS})(await window.__sxpaintSeq.programFrame(${t}, 64, 36)))()`)
  const seen = { red: await prog(0.5), green: await prog(1.35), white: await prog(1.8), yellow: await prog(2.5) }
  assert.ok(isColour(seen.red, [255, 0, 0]) && isColour(seen.green, [0, 255, 0]) && isColour(seen.white, [255, 255, 255], 20) && isColour(seen.yellow, [255, 255, 0], 20), JSON.stringify(seen))
  // Undo takes the whole call back, redo brings it again.
  await app.call('undo')
  assert.equal((await app.call('get_sequence')).tracks[0].clips.length, 2)
  await app.call('redo')
  assert.equal((await app.call('get_sequence')).transitions.length, 1)

  // The stage shows the cut while the Sequence view is open.
  await page.evaluate('window.__sxpaintTest.motion.setTime(0.5)')
  const stageRed = `(() => { const t = window.__sxpaintTest, c = document.querySelector('.stage__canvas'), r = c.getBoundingClientRect(), s = t.editor.docToScreen(160, 90), k = c.width / r.width; const d = c.getContext('2d').getImageData(Math.round(s.x * k), Math.round(s.y * k), 1, 1).data; return d[0] > 200 && d[1] < 60 && d[2] < 60 })()`
  await until(page, stageRed)

  // A real mouse: trim the document clip's end out to about 3.3 s, then drag the sound so it snaps to that end.
  await page.evaluate('window.__sxpaintTest.motion.setTime(0)')
  const box = (sel) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height } })()`)
  const docBox = await box(`.sq-clip[data-id="${docClip.id}"]`)
  const pps = docBox.w / 1
  const steps1 = await page.evaluate('window.__sxpaintTest.editor.history.index')
  const edge = await page.centreOf(`.sq-clip[data-id="${docClip.id}"] .sq-clip__edge[data-edge="end"]`)
  await page.drag([[edge.x, edge.y], [edge.x + pps * 0.25, edge.y], [edge.x + pps * 0.5, edge.y]], { screen: true })
  let now = await app.call('get_sequence')
  const trimmed = now.tracks.find((t) => t.id === 'V1').clips[1]
  assert.ok(Math.abs(trimmed.end - 3.3) < 0.05, `the trim ends near 3.3 s: ${trimmed.end}`)
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), steps1 + 1, 'a trim is one undo step')
  // The timeline got longer, so measure again. 0.5 s → just short of the document clip's end: it snaps on.
  const sndBox = await box(`.sq-clip[data-id="${sound.id}"]`)
  const pps2 = sndBox.w / 2
  const snd = { x: sndBox.x + sndBox.w / 2, y: sndBox.y + sndBox.h / 2 }
  const dx = (trimmed.end - 0.5 - 0.012) * pps2
  await page.drag([[snd.x, snd.y], [snd.x + dx / 2, snd.y], [snd.x + dx, snd.y]], { screen: true })
  now = await app.call('get_sequence')
  const movedSound = now.tracks.find((t) => t.id === 'A1').clips[0]
  assert.equal(movedSound.start, trimmed.end, `the sound snaps to the end of the document clip (dragged ${Math.round(dx)} px at ${Math.round(pps2)} px/s)`)
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), steps1 + 2, 'a move is one undo step')
  // S splits the picked clip at the playhead.
  await page.evaluate('window.__sxpaintTest.motion.setTime(2.3)')
  const docBox2 = await box(`.sq-clip[data-id="${docClip.id}"]`)
  await page.click(docBox2.x + docBox2.w * 0.2, docBox2.y + docBox2.h / 2, { screen: true })
  await page.key('s')
  now = await app.call('get_sequence')
  assert.deepEqual(now.tracks.find((t) => t.id === 'V1').clips.map((c) => c.start), [0, 1.8, 2.3])
  assert.equal(await page.evaluate('window.__sxpaintTest.editor.history.index'), steps1 + 3, 'a split is one undo step')

  // It saves with the media inside, and opens again.
  const file = work('cut.sxp')
  await app.call('save_image', { path: file })
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: file, discard_unsaved: true })
  const back = await app.call('get_sequence')
  assert.deepEqual(back.tracks.map((t) => t.clips.map((c) => [c.start, c.end, c.in])), now.tracks.map((t) => t.clips.map((c) => [c.start, c.end, c.in])))
  assert.ok(isColour(await prog(0.5), [255, 0, 0]), 'the video came back from the file')

  // Export: the cut with its mixed sound. Pictures and sound read back from the file.
  const t0 = Date.now()
  const out = await exportVideo(app, { path: work('cut.webm'), format: 'webm' })
  const secs = (Date.now() - t0) / 1000
  assert.equal(out.sequence, true)
  assert.equal(out.sound, true, 'the export carries the mix')
  assert.ok(Math.abs(out.duration - (movedSound.end)) < 0.05, `the export runs to the end of the sound: ${out.duration}`)
  const read = await page.evaluate(`(async () => {
    const f = await window.sxpaint.readFile(${JSON.stringify(work('cut.webm'))})
    const url = URL.createObjectURL(new Blob([f.data], { type: 'video/webm' }))
    const v = document.createElement('video')
    v.muted = true
    v.src = url
    await new Promise((r, j) => { v.onloadeddata = r; v.onerror = () => j(new Error('the export does not load')) })
    if (!Number.isFinite(v.duration)) await new Promise((r) => { v.ondurationchange = () => Number.isFinite(v.duration) && r(); v.currentTime = 1e7 })
    const buf = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(f.data.slice().buffer)
    const ch = buf.getChannelData(0), rate = buf.sampleRate
    const win = (a, b) => {
      let s = 0, z = 0, n = 0, prev = 0
      for (let i = Math.floor(a * rate); i < Math.min(ch.length, b * rate); i++) { const x = ch[i]; s += x * x; n++; if ((x >= 0) !== (prev >= 0)) z++; prev = x }
      return { rms: Math.round(Math.sqrt(s / Math.max(1, n)) * 1000) / 1000, hz: Math.round(z / 2 / (b - a)) }
    }
    URL.revokeObjectURL(url)
    return { length: buf.duration, video: v.duration, first: win(0.3, 1.1), gap: win(2.1, 3.2), tone: win(3.7, 4.7) }
  })()`)
  // Every frame, from the file: red, green from 1 s, the dip to white around 1.8 s, yellow until the trim, then nothing.
  const { frames } = await webmFrames(page, work('cut.webm')), tail = Math.ceil(trimmed.end * 30 - 1e-6)
  assert.equal(frames.length, Math.round(movedSound.end * 30), 'no frame is missing')
  frames.forEach((f, i) => {
    assert.ok(f.time <= i / 30 + 1e-6 && f.time > i / 30 - 0.0011, `frame ${i} is stamped ${f.time}`)
    const want = i < 30 ? [255, 0, 0] : i < 48 ? [0, 255, 0] : i === 54 ? [255, 255, 255] : i > 60 && i < tail ? [255, 255, 0] : i >= tail ? [0, 0, 0] : null
    if (want) assert.ok(isColour(f.rgb, want, 30), `frame ${i} is ${f.rgb}, not ${want}`)
  })
  // The video's own 440 Hz tone, then silence (the document clip has none), then the 880 Hz sound at half volume.
  assert.ok(read.first.rms > 0.15 && Math.abs(read.first.hz - 440) < 30, `the video's sound: ${JSON.stringify(read.first)}`)
  assert.ok(read.gap.rms < 0.01, `silence under the document clip: ${JSON.stringify(read.gap)}`)
  assert.ok(read.tone.rms > 0.1 && read.tone.rms < 0.25 && Math.abs(read.tone.hz - 880) < 40, `the sound clip at half volume: ${JSON.stringify(read.tone)}`)
  return `export ${out.duration} s in ${secs.toFixed(1)} s; all ${frames.length} frames right; sound rms ${read.first.rms} @${read.first.hz} Hz, gap ${read.gap.rms}, clip ${read.tone.rms} @${read.tone.hz} Hz`
})

check('video export: every frame has its own picture and time, and the sound its place, on a slowed-down computer', async (app) => {
  const page = await app.page()
  const COLOURS = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255]]
  // A new colour every 2 frames for 2 s, and a click at exactly 1 s.
  await app.call('new_canvas', { width: 320, height: 180, background: '#ff0000' })
  for (const [n, c] of COLOURS.slice(1).entries()) {
    await app.call('add_layer', { name: `C${n}` })
    await app.call('draw_shapes', { shapes: [{ type: 'rect', x: 0, y: 0, width: 320, height: 180, fill: `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}` }] })
    const keyframes = [{ property: 'opacity', time: 0, value: 0, easing: 'hold' }]
    for (let i = n + 1; i < 30; i += 6) keyframes.push({ property: 'opacity', time: (i * 2) / 30, value: 1, easing: 'hold' }, { property: 'opacity', time: (i * 2 + 2) / 30, value: 0, easing: 'hold' })
    await app.call('animate_layer', { keyframes: keyframes.filter((k) => k.time <= 2) })
  }
  await app.call('set_timeline', { duration: 2, fps: 30, loop: true })
  const wav = toneWav(440, 2)
  wav.fill(0, 44, 44 + Math.round((wav.length - 44) / 2))
  writeFileSync(work('click.wav'), wav)
  await app.call('soundtrack', { path: work('click.wav') })
  const at = (i) => COLOURS[Math.floor(i / 2) % 6]
  const onset = (path) => page.evaluate(`(async () => {
    const f = await window.sxpaint.readFile(${JSON.stringify(path)})
    const b = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(f.data.slice().buffer), d = b.getChannelData(0)
    return { at: d.findIndex((v) => Math.abs(v) > 0.1) / 48000, length: b.duration }
  })()`)
  const slow = (rate) => page.send('Emulation.setCPUThrottlingRate', { rate })
  let ms = 0
  await slow(6)
  try {
    const t0 = Date.now()
    for (const ext of ['webm', 'mp4']) assert.equal((await exportVideo(app, { path: work(`busy.${ext}`) })).sound, true)
    ms = Date.now() - t0
  } finally {
    await slow(1)
  }
  const webm = await webmFrames(page, work('busy.webm')), mp4 = readMp4(readFileSync(work('busy.mp4')))
  assert.deepEqual([webm.frames.length, mp4.tracks[0].samples.length], [60, 60], 'no frame is missing')
  webm.frames.forEach((f, i) => assert.ok(isColour(f.rgb, at(i)) && f.time <= i / 30 + 1e-6 && f.time > i / 30 - 0.0011, `webm frame ${i}: ${f.rgb} at ${f.time}`))
  mp4.tracks[0].samples.forEach((f, i) => assert.ok(Math.abs(f.time - i / 30) < 1e-4, `mp4 frame ${i} at ${f.time}`))
  assert.deepEqual(mp4.order, ['ftyp', 'moov', 'mdat'], 'the MP4 starts playing before all of it is there')
  for (const ext of ['webm', 'mp4']) {
    const s = await onset(work(`busy.${ext}`))
    assert.ok(Math.abs(s.at - 1) < 0.003 && Math.abs(s.length - 2) < 0.03, `${ext} sound starts at ${s.at} of ${s.length}`)
  }
  // Both files as clips: every frame of the program, then exported once more on the slow computer.
  for (const ext of ['webm', 'mp4']) {
    await app.call('new_canvas', { width: 320, height: 180, background: '#ffffff' })
    await app.call('set_timeline', { fps: 30 })
    await app.call('soundtrack', { remove: true })
    await app.call('edit_sequence', { ops: [{ op: 'add_clip', path: work(`busy.${ext}`) }] })
    await slow(6)
    try {
      await exportVideo(app, { path: work('again.webm') })
    } finally {
      await slow(1)
    }
    const { frames } = await webmFrames(page, work('again.webm'))
    assert.equal(frames.length, 60)
    frames.forEach((f, i) => assert.ok(isColour(f.rgb, at(i), 60), `the ${ext} clip exported again, frame ${i}: ${f.rgb}, not ${at(i)}`))
  }
  return `240 frames right; two exports in ${ms} ms`
})

/** Half a car body seen from the front of the canvas: sections from nose to tail, mirrored across z. */
const BODY = (() => {
  // x, then the sill, waist, shoulder and roof: [height above the ground line, half width]
  const rows = [
    [60, [[14, 50], [38, 58], [52, 50], [58, 0]]],
    [130, [[8, 62], [44, 72], [64, 60], [72, 0]]],
    [210, [[8, 64], [48, 74], [76, 60], [88, 0]]],
    [290, [[8, 64], [50, 75], [108, 50], [122, 0]]],
    [370, [[8, 64], [52, 75], [110, 50], [124, 0]]],
    [450, [[12, 60], [50, 70], [80, 54], [92, 0]]]
  ]
  return rows.map(([x, pts]) => ({ points: pts.map(([h, w], i) => ({ x, y: 330 - h, z: w, ...(i === 1 ? { sharp: true, round: 6 } : {}) })) }))
})()

check('surface through curves, panels on hinges, bump check', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff', discard_unsaved: true })
  const body = await app.call('surface_3d', { curves: BODY, mirror: { axis: 'z', at: 0 }, thickness: 3, detail: 2.2, color: '#b0312a', finish: 'gloss', name: 'Body', geometry: true })
  assert.equal(body.loft.curves, 6)
  assert.ok(Math.abs(body.depth - 150) < 4, `both halves: ${body.depth} deep`)
  assert.ok(Math.abs(body.surface_curves.curves[1].points[1].x - 130) < 0.1 && Math.abs(body.surface_curves.curves[1].points[1].y - 286) < 0.1, 'curves read back where they were given')
  await app.call('set_3d_view', { yaw: 25, pitch: 22 })
  const checked = await app.call('check_surface', { id: body.id, picture: 'zebra', max_size: 512 })
  assert.ok(checked.objects[0].measured > 1000, `${checked.objects[0].measured} points measured`)
  assert.equal(checked.smooth, true, JSON.stringify(checked.objects[0]))
  const stripes = await pixels(checked.picture)
  let dark = 0, light = 0
  for (let i = 0; i < stripes.data.length; i += 4) {
    if (stripes.data[i] < 60) dark++
    else if (stripes.data[i] > 150 && stripes.data[i] < 250) light++
  }
  assert.ok(dark > 3000 && light > 3000, `stripes: ${dark} dark, ${light} light`)

  const door = await app.call('cut_panel', {
    id: body.id, name: 'Door', from: 'front', outline: [{ x: 225, y: 310 }, { x: 225, y: 262 }, { x: 262, y: 236 }, { x: 345, y: 234 }, { x: 345, y: 310 }], corner: 6, gap: 1.6,
    hinge: { side: 'left', open: 60 }, mirror: 'z', inner_color: '#333333'
  })
  assert.equal(door.panels.length, 2, 'one on each side')
  const hood = await app.call('cut_panel', { id: body.id, name: 'Hood', from: 'top', outline: [{ x: 85, z: 40 }, { x: 195, z: 46 }, { x: 195, z: -46 }, { x: 85, z: -40 }], corner: 8, gap: 1.6, hinge: 'right', bay: 25 })
  assert.equal(door.panels[0].hinge.property, 'rotation_y')
  assert.equal(hood.panels[0].hinge.property, 'rotation_z')
  const list = async () => (await app.call('get_canvas_info')).objects_3d
  const at = async (id) => (await list()).find((o) => o.id === id)
  assert.equal((await at(body.id)).loft.openings, 3)

  // Opening swings the panel out, away from the body, and nothing else moves.
  const boxOf = async (g) => (await app.call('get_canvas_info')).groups_3d.find((x) => x.id === g).box
  await app.call('set_3d_view', { yaw: 0, pitch: 0 })
  const h = hood.panels[0].hinge
  const shut = await boxOf(h.group)
  await app.call('update_3d_object', { id: h.group, rotation: { z: h.open } })
  const open = await boxOf(h.group)
  assert.ok(open.top < shut.top - 50, `the hood goes up: ${shut.top} to ${open.top}`)
  assert.ok(open.right < shut.right + 6, 'and stays at its hinge')
  await app.call('set_3d_view', { yaw: 0, pitch: 85 })
  const d = door.panels.map((p) => p.hinge)
  const doors = [await boxOf(d[0].group), await boxOf(d[1].group)]
  for (const x of d) await app.call('update_3d_object', { id: x.group, rotation: { y: x.open } })
  const wide = [await boxOf(d[0].group), await boxOf(d[1].group)]
  assert.ok(wide[0].bottom > doors[0].bottom + 50, `the near door swings toward the viewer: ${doors[0].bottom} to ${wide[0].bottom}`)
  assert.ok(wide[1].top < doors[1].top - 50, `the far one away: ${doors[1].top} to ${wide[1].top}`)

  const all = await app.call('check_surface', { ids: [body.id, ...door.panels.map((p) => p.panel), hood.panels[0].panel] })
  assert.equal(all.smooth, true, JSON.stringify(all.objects.map((o) => [o.name, o.worst_degrees, o.places.slice(0, 2)])))

  await app.call('set_3d_view', { yaw: 32, pitch: 24 })
  await app.call('set_3d_lighting', { shadows: true })
  const note = await golden('body-panels', await image(app))

  // Each cut went into the sheet the last one left; doing them all over gives the same body.
  await app.call('surface_3d', { id: body.id, set_points: [{ curve: 1, point: 1, y: 286 }] })
  const again = (await app.call('check_surface', { id: body.id })).objects[0]
  assert.ok(Math.abs(again.measured - all.objects[0].measured) < all.objects[0].measured * 0.01, `${all.objects[0].measured} points, ${again.measured} made anew`)
  assert.equal(again.bumps, 0)
  await app.call('undo')

  // Reshaping keeps the openings; undo takes back one step at a time.
  await app.call('surface_3d', { id: body.id, set_points: [{ curve: 5, point: 3, y: 225 }] })
  assert.equal((await at(body.id)).loft.openings, 3)
  await app.call('undo')
  assert.ok(Math.abs((await at(body.id)).width - 390) < 1)
  const count = (await list()).length
  await app.call('undo', { steps: 1 })
  assert.ok((await list()).length <= count)
  await expectBridgeError(app.call('cut_panel', { id: body.id, outline: [{ x: 5, y: 5 }, { x: 40, y: 5 }, { x: 40, y: 40 }] }), /doesn't lie over/)
  await expectBridgeError(app.call('surface_3d', { curves: [{ points: [{ x: 0, y: 0 }, { x: 9, y: 9 }] }] }), /at least 2 curves/)
  return note
})

check('a panel on a tilted hinge, in a turned group; creases smooth right', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff', discard_unsaved: true })
  const box = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, width: 200, height: 200, depth: 80, rotation: { x: 0, y: 0, z: 0 } })
  const g = await app.call('group_3d_objects', { ids: [box.id] })
  await app.call('update_3d_object', { id: g.id, rotation: { y: 40 } })
  const cut = await app.call('cut_panel', { id: box.id, outline: [{ x: 200, y: 200 }, { x: 310, y: 200 }, { x: 310, y: 310 }, { x: 200, y: 310 }], hinge: { from: { x: 200, y: 200, z: 40 }, to: { x: 215, y: 310, z: 40 }, open: 80 }, gap: 2 })
  const h = cut.panels[0].hinge
  const info = async () => (await app.call('get_canvas_info')).groups_3d
  const before = (await info()).find((x) => x.id === h.group).box
  assert.ok(Math.abs(before.top - 200) < 14 && Math.abs(before.bottom - 310) < 14, `in place in the turned group: ${JSON.stringify(before)}`)
  await app.call('update_3d_object', { id: h.group, rotation: { y: h.open } })
  const after = (await info()).find((x) => x.id === h.group).box
  assert.ok(Math.abs(after.left - before.left) < 6 && after.right > before.right + 8, `it turns: ${JSON.stringify([before, after])}`)

  const c = await app.call('add_3d_object', { shape: 'cube', x: 100, y: 100, size: 80 })
  await app.call('edit_mesh', { id: c.id, ops: [{ op: 'select', facing: 'up' }, { op: 'crease' }] })
  const mod = await app.call('add_modifier', { id: c.id, kind: 'subdivision', levels: 3 })
  assert.ok(!mod.issues?.length, JSON.stringify(mod))
  const path = work('creased.sxp')
  mkdirSync(work(), { recursive: true })
  await app.call('save_image', { path })
  const first = await image(app)
  await app.call('open_image', { path, discard_unsaved: true })
  assert.ok(isSame(await difference(first, await image(app))), 'saved and opened the same')
})

check('the Body section: a surface through drawn curves, a panel cut and opened, stripes and bumps over the view', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff', discard_unsaved: true })
  const ids = []
  for (const [x, h] of [[90, 60], [210, 110], [330, 120], [430, 70]]) {
    const c = await app.call('add_curve', { as: 'path', stroke: 3, points: [{ x, y: 330, z: 70, out: { x: 0, y: -h * 0.55, z: 0 } }, { x, y: 330 - h, z: 0, in: { x: 0, y: 0, z: 40 }, out: { x: 0, y: 0, z: -40 } }, { x, y: 330, z: -70, in: { x: 0, y: -h * 0.55, z: 0 } }] })
    ids.push(c.id)
  }
  const page = await app.page()
  const pick = (first, ...more) => page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'select', selectedId: ${JSON.stringify(first)}, picked: ${JSON.stringify(more)} }) })()`)
  const press = async (label) => {
    const ok = await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.scrollIntoView({ block: 'center' }); b.click(); return true })()`)
    assert.ok(ok, `no "${label}" button to press`)
    await sleep(250)
  }
  const chosen = () => page.evaluate('window.__sxpaintTest.three.getState().selectedId')
  const shot = async (name) => {
    if (!process.env.SXPAINT_SHOTS) return
    await page.evaluate(`(() => { const c = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Color'); if (c?.getAttribute('aria-expanded') !== 'false') c?.click(); [...document.querySelectorAll('.three-section__subtitle')].find((x) => x.textContent === 'Body')?.scrollIntoView() })()`)
    await sleep(200)
    writeFileSync(work(`${name}.png`), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  }
  const info = () => app.call('get_canvas_info')
  mkdirSync(work(), { recursive: true })
  await pick(...ids)
  await sleep(250)
  await press('Surface through curves')
  const body = await chosen()
  const made = (await info()).objects_3d.find((o) => o.id === body)
  assert.equal(made.loft.curves, 4)
  const drawn = Math.max(...(await info()).objects_3d.filter((o) => ids.includes(o.id)).map((o) => o.depth)) - 3
  assert.ok(Math.abs(made.width - 340) < 3 && Math.abs(made.depth - drawn) < 5, `${made.width} × ${made.depth}, drawn ${drawn}`)

  // Corners drawn stay sharp lines, and the surface no wider than they are.
  const cornered = []
  for (const x of [60, 200]) cornered.push((await app.call('add_curve', { as: 'path', stroke: 3, points: [{ x, y: 470, z: 40 }, { x, y: 420, z: 40 }, { x, y: 420, z: -40 }, { x, y: 470, z: -40 }] })).id)
  await pick(...cornered)
  await sleep(250)
  await press('Surface through curves')
  const boxy = await chosen()
  assert.ok(Math.abs((await info()).objects_3d.find((o) => o.id === boxy).depth - 80) < 0.5)
  await app.call('undo')
  await pick(body)
  await sleep(250)

  await press('Check for bumps')
  assert.match(await page.evaluate(`document.querySelector('.three-panel, .panel--three, body').innerText`), /No bumps\. The surface is within|bumpy place/)
  await shot('body-check')

  const door = await app.call('add_3d_object', { shape: 'doodle', x: 265, y: 290, points: [{ x: 220, y: 262 }, { x: 310, y: 262 }, { x: 310, y: 318 }, { x: 220, y: 318 }], depth: 10, z: 120 })
  await pick(body, door.id)
  await sleep(250)
  await shot('body-cut')
  await press('Cut panel')
  const group = await chosen(), g = (await info()).groups_3d.find((x) => x.id === group)
  assert.equal(g.hinge.axis ?? g.hinge.property?.slice(-1), 'y', JSON.stringify(g.hinge))
  assert.equal((await info()).objects_3d.find((o) => o.id === door.id).visible, false, 'the outline is put away')

  const bar = await page.evaluate(`(() => { const s = [...document.querySelectorAll('[role="slider"]')].find((x) => x.getAttribute('aria-label') === 'Open'); if (!s) return null; s.scrollIntoView({ block: 'center' }); const r = s.getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()`)
  assert.ok(bar, 'no Open slider')
  const mouse = (type, t) => page.send('Input.dispatchMouseEvent', { type, x: bar[0] + bar[2] * t, y: bar[1] + bar[3] / 2, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  await mouse('mousePressed', 0.1)
  for (const t of [0.4, 0.7, 0.95]) {
    await mouse('mouseMoved', t)
    await sleep(80)
  }
  await mouse('mouseReleased', 0.95)
  await sleep(250)
  const turned = (await info()).groups_3d.find((x) => x.id === group).rotation.y
  assert.ok(Math.abs(turned) > 40, `the door stands open: ${turned}`)
  await shot('body-open')
  await app.call('undo')
  assert.ok(Math.abs((await info()).groups_3d.find((x) => x.id === group).rotation.y) < 0.01, 'one undo shuts it')

  // The door keyframed, as any group.
  await app.call('animate_layer', { keyframes: [{ object: group, property: 'rotation_y', time: 0, value: 0 }, { object: group, property: 'rotation_y', time: 1, value: turned }] })
  assert.ok((await difference(await image(app, { time: 0 }), await image(app, { time: 1 }))).changed > 0.005, 'the keyframes open it')
})

// ── Phase 13: sharp materials, raised detail, texture tiles, staying out of the way ──

/**
 * Pixels an edge between two colours takes along a row: from 15% to 85% of the
 * way between what lies 10 px to its left and right. (Further out, the live
 * picture's bounce light brightens dark colours beside light ones.) The middle
 * value over many rows.
 */
async function edgeWidth(png) {
  const { data, width, height } = await pixels(png)
  const widths = []
  for (let y = Math.floor(height * 0.1); y < height * 0.9; y += 3) {
    const v = Array.from({ length: width }, (_, x) => data[(y * width + x) * 4 + 1])
    let at = 11
    for (let x = 11; x < width - 11; x++) if (Math.abs(v[x + 1] - v[x - 1]) > Math.abs(v[at + 1] - v[at - 1])) at = x
    const from = v[at - 10], to = v[at + 10]
    if (Math.abs(to - from) < 80) continue
    let n = 0
    for (let x = at - 9; x < at + 10; x++) {
      const t = (v[x] - from) / (to - from)
      if (t > 0.15 && t < 0.85) n++
    }
    widths.push(n + 1)
  }
  assert.ok(widths.length > 5, 'an edge crosses the picture')
  return widths.sort((p, q) => p - q)[Math.floor(widths.length / 2)]
}

/** How uneven the left outline of the object is, px: the spread of where each row first meets it. */
async function outlineSwing(png, channel = 3) {
  const { data, width, height } = await pixels(png)
  const left = []
  for (let y = 0; y < height; y++) {
    let x = 0
    while (x < width && data[(y * width + x) * 4 + channel] < 128) x++
    if (x < width) left.push(x)
  }
  const middle = left.slice(Math.floor(left.length * 0.2), Math.ceil(left.length * 0.8)).sort((a, b) => a - b)
  return middle[Math.floor(middle.length * 0.95)] - middle[Math.floor(middle.length * 0.05)]
}

const glbTriangles = (json) => json.meshes.flatMap((m) => m.primitives).reduce((n, p) => n + json.accessors[p.indices ?? p.attributes.POSITION].count / 3, 0)

/** Joints 14 px wide on a 300 px wall, at height 0; the bricks stand at 0.62 to 1. */
const BRICKS = {
  nodes: [
    { id: 'b', type: 'brick', params: { scale: 5, mortar: 2, seed: 3 } },
    { id: 'r', type: 'ramp', params: { stops: ['#d8d2c6', '#a8452e'] } },
    { id: 'out', type: 'output' }
  ],
  links: [{ from: 'b', to: 'r' }, { from: 'r', to: 'out', input: 'color' }, { from: 'b', to: 'out', input: 'height' }]
}

check('live materials: a node pattern stays sharp at 16 times zoom, and drives glow, clear coat and opacity', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const wall = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, width: 480, height: 480, depth: 40, color: '#888888', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } })
  const checker = (extra = [], links = []) => ({
    nodes: [{ id: 'c', type: 'checker', params: { scale: 4 } }, { id: 'r', type: 'ramp', params: { stops: ['#000000', '#ffffff'] } }, ...extra, { id: 'out', type: 'output' }],
    links: [{ from: 'c', to: 'r' }, { from: 'r', to: 'out', input: 'color' }, ...links]
  })
  await app.call('set_material', { ids: [wall.id], material: { nodes: checker() } })
  // Look a little beside the middle, so an upright edge of the pattern is in view.
  await app.call('set_3d_view', { yaw: 0, pitch: 0, zoom: 16, pan_x: 6 })
  mkdirSync(work('sharp'), { recursive: true })
  const live = await image(app)
  writeFileSync(work('sharp', 'live.png'), Buffer.from(live, 'base64'))
  const quick = await edgeWidth(live)
  assert.ok(quick <= 3, `an edge of the pattern is ${quick} px wide at 16 times zoom (a 1024 px bake gives about 8)`)
  await app.call('render_3d', { engine: 'path', samples: 32, layers: false, folder: work('sharp') })
  const traced = await edgeWidth(readFileSync(work('sharp', 'render-beauty.png')).toString('base64'))
  assert.ok(traced <= 4, `path traced it is ${traced} px wide`)
  await app.call('set_3d_view', { reset: true })

  // The new outputs: half the squares see-through, then half of them glowing. A plane has no back wall to see through them.
  await app.call('new_canvas', { width: 512, height: 512, background: 'transparent' })
  const sheet = await app.call('add_3d_object', { shape: 'plane', x: 256, y: 256, width: 480, height: 480, color: '#888888', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } })
  await app.call('set_3d_lighting', { shadows: false })
  await app.call('set_material', { ids: [sheet.id], material: { nodes: checker([], [{ from: 'c', to: 'out', input: 'opacity' }]) } })
  // Which places are clear, well inside the 60 px squares. Half-way counts: bounce light leaves a faint glow in the holes.
  const holes = async (png, channel) => {
    const { data, width } = await pixels(png)
    const out = []
    for (let y = 46; y < 496; y += 60) for (let x = 46; x < 496; x += 60) for (const [dx, dy] of [[0, 0], [-20, 0], [20, 0], [0, -20], [0, 20]]) out.push(data[((y + dy) * width + x + dx) * 4 + channel] < 128 ? 1 : 0)
    return out
  }
  const cut = await holes(await image(app, { background: 'transparent' }), 3)
  assert.equal(cut.reduce((n, c) => n + c, 0), cut.length / 2, 'opacity cuts half of the squares out')
  for (const engine of ['high', 'path']) {
    await app.call('render_3d', { engine, samples: 32, passes: ['beauty', 'alpha'], layers: false, folder: work('sharp', engine) })
    const file = (n) => readFileSync(work('sharp', engine, `render-${n}.png`)).toString('base64')
    assert.deepEqual(await holes(file('beauty'), 3), cut, `${engine}: the same holes as on the canvas`)
    assert.deepEqual(await holes(file('alpha'), 0), cut, `${engine}: the alpha pass has them too`)
  }
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  Object.assign(wall, await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, width: 480, height: 480, depth: 40, color: '#888888', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } }))
  await app.call('set_3d_lighting', { intensity: 0 })
  const glow = (stops) => checker([{ id: 'g', type: 'ramp', params: { stops } }], [{ from: 'c', to: 'g' }, { from: 'g', to: 'out', input: 'emission' }])
  await app.call('set_material', { ids: [wall.id], material: { nodes: glow(['#000000', '#000000']) } })
  const dark = await boxColour(await image(app), 0.3, 0.3, 0.7, 0.7)
  await app.call('set_material', { ids: [wall.id], material: { nodes: glow(['#000000', '#ff7a1a']) } })
  const lit = await boxColour(await image(app), 0.3, 0.3, 0.7, 0.7)
  assert.ok(lit[0] > dark[0] + 20 && lit[0] > lit[2] + 20, `the glow is orange: ${lit.map(Math.round)}, without it ${dark.map(Math.round)}`)
  // A lacquer over dark matte paint mirrors the studio lights, as the plain clear coat setting does.
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 256, size: 400, color: '#101010', finish: 'matte' })
  const coat = (value) => ({ nodes: [{ id: 'k', type: 'color', params: { color: '#101010' } }, { id: 'v', type: 'value', params: { value } }, { id: 'out', type: 'output' }], links: [{ from: 'k', to: 'out', input: 'color' }, { from: 'v', to: 'out', input: 'clearcoat' }] })
  const shine = []
  for (const m of [{ nodes: coat(0) }, { nodes: coat(1) }, { nodes: null, clearcoat: 1 }]) {
    await app.call('set_material', { ids: [ball.id], material: m })
    shine.push(Buffer.from(await image(app), 'base64'))
    writeFileSync(work('sharp', `coat-${shine.length}.png`), shine.at(-1))
  }
  const [dull, coated, plain] = shine
  assert.ok((await difference(dull, coated)).changed > 0.05, 'clear coat shows')
  const like = (await difference(coated, plain)).changed
  assert.ok(like < 0.05, `a graph's clear coat looks like the setting's (${(like * 100).toFixed(1)}% changed)`)
  return `edges ${quick} px live, ${traced} px path traced, at 16 times zoom`
})

check('raised detail: bricks change the outline, path trace, export, scale with the wall, save, and come off again', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const wall = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, width: 300, height: 300, depth: 120, color: '#a8452e', finish: 'matte', rotation: { x: 0, y: 0, z: 0 } })
  await app.call('set_3d_lighting', { shadows: false })
  for (const d of ['flat', 'raised', 'traced', 'models']) mkdirSync(work('raised', d), { recursive: true })
  const matte = async (name) => {
    await app.call('render_3d', { engine: 'high', passes: ['alpha'], layers: false, folder: work('raised', name) })
    return outlineSwing(readFileSync(work('raised', name, 'render-alpha.png')).toString('base64'), 0)
  }
  await app.call('set_material', { ids: [wall.id], material: { nodes: BRICKS } })
  const before = await image(app)
  const flat = await matte('flat')
  await app.call('export_3d', { path: work('raised', 'models', 'flat.glb') })
  const set = await app.call('set_material', { ids: [wall.id], material: { displacement: { amount: 16, mid: 0 } } })
  assert.deepEqual(set.objects[0].material.displacement, { amount: 16, mid: 0 })
  assert.ok(set.objects[0].material.nodes, 'the graph is kept')
  const raised = await matte('raised')
  assert.ok(flat <= 1, `a plain wall has a straight side: ${flat} px`)
  // The lowest brick stands 0.62 of 16 px, 9.9, above the joints.
  assert.ok(raised >= 8, `the joints cut into the outline: ${raised} px of 16`)
  const r = await app.call('render_3d', { engine: 'path', samples: 32, layers: false, folder: work('raised', 'traced') })
  const traced = await outlineSwing(readFileSync(work('raised', 'traced', 'render-beauty.png')).toString('base64'))
  assert.ok(traced >= 8, `and in the path-traced picture: ${traced} px`)
  assert.equal(r.reduced, undefined, `nothing had to shrink: ${JSON.stringify(r.reduced)}`)
  // Exported, the bricks are triangles.
  await app.call('export_3d', { path: work('raised', 'models', 'raised.glb') })
  const a = glbJson(work('raised', 'models', 'flat.glb')), b = glbJson(work('raised', 'models', 'raised.glb'))
  assert.ok(glbTriangles(b) > glbTriangles(a) * 20, `${glbTriangles(a)} triangles flat, ${glbTriangles(b)} raised`)
  const wide = (j) => Math.max(...j.meshes.flatMap((m) => m.primitives).map((p) => j.accessors[p.attributes.POSITION].max[0]))
  assert.ok(wide(b) > wide(a) * 1.05, `the exported wall stands out: ${wide(a)} to ${wide(b)}`)
  // Saved and opened, it is the same.
  const shown = await image(app)
  await app.call('save_image', { path: work('raised', 'wall.sxp') })
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: work('raised', 'wall.sxp'), discard_unsaved: true })
  assert.ok((await difference(Buffer.from(shown, 'base64'), Buffer.from(await image(app), 'base64'))).changed < 0.01, 'opened again it looks the same')
  // One and a half times the size, one and a half times the height; null takes it off.
  const id = (await app.call('get_canvas_info')).objects_3d[0].id
  await app.call('update_3d_object', { id, width: 450, height: 450, depth: 180 })
  const grown = await app.call('set_material', { ids: [id], material: { displacement: { mid: 0.5 } } })
  assert.ok(Math.abs(grown.objects[0].material.displacement.amount - 24) < 0.1, `16 px on a wall 1.5 times as big are 24: ${JSON.stringify(grown.objects[0].material.displacement)}`)
  await app.call('update_3d_object', { id, width: 300, height: 300, depth: 120 })
  const off = await app.call('set_material', { ids: [id], material: { displacement: null } })
  assert.equal(off.objects[0].material.displacement, undefined)
  assert.ok((await difference(Buffer.from(before, 'base64'), Buffer.from(await image(app), 'base64'))).changed < 0.005, 'taken off, the picture is the one from before')
  await expectBridgeError(app.call('set_material', { ids: [id], material: { displacement: { amount: 0 } } }), /above 0/)
  await expectBridgeError(app.call('set_material', { ids: [id], material: { displacement: { mid: 0.2 } } }), /amount/)
  return `outline ${flat} px flat, ${raised} px raised, ${traced} px path traced; ${glbTriangles(b).toLocaleString('en')} triangles exported`
})

check('texture tiles: a model painted over four textures saves, opens and exports the same', async (app) => {
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const box = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 260, size: 260, color: '#e9e4dc', finish: 'matte' })
  await app.call('set_3d_view', { yaw: -30, pitch: 22 })
  const u = await app.call('unwrap_uv', { id: box.id, size: 512, tiles: 4 })
  await app.call('paint_3d', { id: box.id, add: [{ name: 'Marks' }], target: 'Marks', color: '#1d5fd0', size: 26, strokes: [{ points: [[180, 250], [256, 300], [330, 340]] }, { points: [[200, 150], [300, 170]] }, { points: [[350, 240], [380, 300]] }] })
  const of = async () => (await app.call('get_canvas_info')).objects_3d[0]
  assert.equal((await of()).paint.tiles, 4, JSON.stringify((await of()).paint))
  const bluePixels = async (png) => {
    const { data } = await pixels(png)
    let n = 0
    for (let i = 0; i < data.length; i += 4) if (data[i + 2] > data[i] + 60) n++
    return n
  }
  const painted = await image(app)
  const marks = await bluePixels(painted)
  assert.ok(marks > 1500, `the strokes show on every side they were drawn on: ${marks} px`)
  await app.call('save_image', { path: work('tiled.sxp') })
  await app.call('new_canvas', { width: 64, height: 64 })
  await app.call('open_image', { path: work('tiled.sxp'), discard_unsaved: true })
  assert.equal((await of()).paint.tiles, 4)
  const again = await difference(Buffer.from(painted, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(again.changed < 0.01, `opened again it looks the same (${(again.changed * 100).toFixed(2)}% changed)`)
  mkdirSync(work('models'), { recursive: true })
  await app.call('export_3d', { path: work('models', 'tiled.glb') })
  const json = glbJson(work('models', 'tiled.glb'))
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  await app.call('import_3d', { path: work('models', 'tiled.glb') })
  await app.call('set_3d_view', { yaw: -30, pitch: 22 })
  const kept = await bluePixels(await image(app))
  assert.ok(kept > 300, `the paint is on the exported model: ${kept} px`)
  await expectBridgeError(app.call('unwrap_uv', { id: (await of()).id, tiles: 3 }), /tiles must be 1, 4, 9 or 16/)
  return `${u.charts} islands on 4 tiles, ${json.images?.length ?? 0} pictures in the GLB`
})

check('power: read without changing, kept on disk, and a lost graphics context comes back with the same picture', async (app) => {
  const page = await app.page()
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  await app.call('add_3d_object', { shape: 'sphere', x: 180, y: 260, size: 220, color: '#ffffff', finish: 'satin-metal' })
  const cube = await app.call('add_3d_object', { shape: 'cube', x: 370, y: 270, size: 180, color: '#a8452e', finish: 'matte' })
  await app.call('set_material', { ids: [cube.id], material: { nodes: { ...BRICKS, links: BRICKS.links.slice(0, 2) } } })
  const start = await app.call('power_3d')
  assert.equal(start.mode, 'balanced')
  assert.ok(start.hardware.threads > 0 && start.hardware.memory_mb > 0, JSON.stringify(start.hardware))
  assert.equal((await app.call('power_3d')).mode, 'balanced', 'reading changes nothing')
  const gentle = await app.call('power_3d', { mode: 'gentle' })
  assert.ok(gentle.limits.processor_threads < start.limits.processor_threads && gentle.limits.video_memory_mb <= start.limits.video_memory_mb && gentle.limits.graphics_rest > start.limits.graphics_rest, JSON.stringify(gentle.limits))
  assert.equal(JSON.parse(readFileSync(join(homeDir, 'userData', 'power.json'), 'utf8')).mode, 'gentle', 'it is kept for the next launch')
  assert.equal((await page.evaluate('window.sxpaint.getPower(0)')).mode, 'gentle', 'the main process has it too')
  await expectBridgeError(app.call('power_3d', { mode: 'turbo' }), /gentle, balanced, full/)
  await app.call('power_3d', { mode: 'balanced' })

  // The driver resets: every texture and shader is gone.
  const before = await image(app)
  const dropped = await page.evaluate(`(async () => {
    const gl = window.__sxpaintTest.webgl().getContext(), ext = gl.getExtension('WEBGL_lose_context')
    ext.loseContext()
    await new Promise((r) => setTimeout(r, 300))
    const lost = gl.isContextLost()
    ext.restoreContext()
    await new Promise((r) => setTimeout(r, 1500))
    return { lost, back: !gl.isContextLost() }
  })()`)
  assert.deepEqual(dropped, { lost: true, back: true })
  const d = await difference(Buffer.from(before, 'base64'), Buffer.from(await image(app), 'base64'))
  assert.ok(d.changed < 0.005, `the picture is the same after the reset (${(d.changed * 100).toFixed(2)}% changed)`)
  await app.call('update_3d_object', { id: cube.id, x: 380 })
  mkdirSync(work('reset'), { recursive: true })
  await app.call('render_3d', { engine: 'path', samples: 32, layers: false, folder: work('reset') })
  const ball = await boxBrightness(readFileSync(work('reset', 'render-beauty.png')).toString('base64'), 0.25, 0.35, 0.45, 0.65)
  assert.ok(ball > 30, `path tracing works after it too: ${ball.toFixed(0)}`)
  return `${start.hardware.graphics_card}: ${start.limits.video_memory_mb} MB in balanced, ${gentle.limits.video_memory_mb} in gentle`
})

checkAfterRestart('power: the mode is the same after closing and opening the app', (app) => app.call('power_3d', { mode: 'gentle' }), async (app) => {
  const p = await app.call('power_3d')
  assert.equal(p.mode, 'gentle')
  const fresh = await (await app.page()).evaluate('window.sxpaint.getPower(0)')
  assert.equal(fresh.mode, 'gentle', 'the main process read it from disk')
  return `${p.mode}: ${p.limits.processor_threads} threads, ${p.limits.video_memory_mb} MB`
})

/** Finds, presses and drags the 3D panel's controls with a real mouse. */
async function panelHands(app) {
  const page = await app.page()
  const box = (find) => page.evaluate(`(() => { const el = ${find}; if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()`)
  const press = async (find, what) => {
    const b = await box(find)
    assert.ok(b, `there is no ${what}`)
    await page.click(b[0] + b[2] / 2, b[1] + b[3] / 2, { screen: true })
    await sleep(300)
  }
  return {
    page, press,
    pick: async (id) => {
      await page.evaluate(`(() => { const t = window.__sxpaintTest; t.ui.getState().setTool('3d'); t.three.getState().set({ mode: 'select', selectedId: ${JSON.stringify(id)}, picked: [] }) })()`)
      await sleep(300)
    },
    toggle: (label) => press(`[...document.querySelectorAll('label')].find((x) => x.textContent.trim() === ${JSON.stringify(label)})`, `"${label}" switch`),
    slide: async (label, from, to) => {
      const b = await box(`[...document.querySelectorAll('[role="slider"]')].find((x) => x.getAttribute('aria-label') === ${JSON.stringify(label)})`)
      assert.ok(b, `there is no ${label} slider`)
      const at = (t) => [b[0] + b[2] * t, b[1] + b[3] / 2]
      await page.drag([at(from), at((from + to) / 2), at(to)], { screen: true, stepMs: 60 })
      await sleep(400)
    },
    steps: () => page.evaluate('window.__sxpaintTest.editor.history.index'),
    shot: async (name, title) => {
      if (!process.env.SXPAINT_SHOTS) return
      // A tall window, so a whole group of controls is in the picture.
      await page.send('Emulation.setDeviceMetricsOverride', { ...PAGE, height: 1700 })
      await sleep(400)
      await page.evaluate(`[...document.querySelectorAll('.three-section__subtitle, .field__label')].find((x) => x.textContent === ${JSON.stringify(title)})?.scrollIntoView({ block: 'center' })`)
      await sleep(200)
      mkdirSync(work('shots'), { recursive: true })
      writeFileSync(work('shots', `${name}.png`), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
      await page.send('Emulation.setDeviceMetricsOverride', PAGE)
      await sleep(300)
    }
  }
}

check('the panel: raised detail works by hand, and the node editor offers the new outputs', async (app) => {
  const { page, pick, toggle, slide, steps, shot } = await panelHands(app)
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const wall = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 300, color: '#a8452e', finish: 'matte' })
  await app.call('set_material', { ids: [wall.id], material: { nodes: BRICKS } })
  const material = async () => (await app.call('get_canvas_info')).objects_3d.find((o) => o.id === wall.id).material ?? {}
  await pick(wall.id)
  const s0 = await steps()
  await toggle('Raise the surface by its relief')
  const on = (await material()).displacement
  assert.equal(on?.amount, 6, `2% of 300 px: ${JSON.stringify(on)}`)
  assert.equal(await steps(), s0 + 1)
  // The wall has to stay in the picture while it is raised.
  const seen = await boxColour(await image(app), 0.35, 0.35, 0.65, 0.65)
  assert.ok(seen[0] > seen[2] + 20, `the raised bricks are drawn: ${seen.map(Math.round)}`)
  await slide('Raised height', 0.3, 0.7)
  const higher = (await material()).displacement.amount
  assert.ok(higher > 8, `the slider raises it: ${higher}`)
  assert.equal(await steps(), s0 + 2, 'one drag is one undo step')
  await slide('Middle', 0.5, 0.1)
  assert.ok((await material()).displacement.mid < 0.3)
  await toggle('Choose the face size')
  assert.ok((await material()).displacement.detail > 0)
  await shot('raised', 'Raised detail')
  await toggle('Choose the face size')
  assert.equal((await material()).displacement.detail, undefined)
  await toggle('Raise the surface by its relief')
  assert.equal((await material()).displacement, undefined)
  assert.ok((await material()).nodes, 'the graph stays')
  await app.call('undo')
  assert.ok((await material()).displacement, 'undo raises it again')

  await page.evaluate(`window.__sxpaintTest.run('3d.node-editor')`)
  await until(page, `document.querySelectorAll('.nodes__node').length > 0`)
  const sockets = await page.evaluate(`[...document.querySelectorAll('[data-node="out"][data-input]')].map((x) => x.getAttribute('data-input'))`)
  await shot('nodes', 'Raised detail')
  await page.evaluate(`document.querySelector('[aria-label="Close the node editor"]').click()`)
  for (const s of ['color', 'roughness', 'metalness', 'bump', 'height', 'clearcoat', 'emission', 'opacity']) assert.ok(sockets.includes(s), `the output node has ${s}: ${sockets}`)
})

check('the panel: the Tiles choice spreads the paint and says what it costs', async (app) => {
  const { page, pick, shot } = await panelHands(app)
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const box = await app.call('add_3d_object', { shape: 'cube', x: 256, y: 256, size: 300, color: '#e9e4dc', finish: 'matte' })
  await app.call('unwrap_uv', { id: box.id, size: 512 })
  await app.call('paint_3d', { id: box.id, add: [{ name: 'Marks' }], target: 'Marks', strokes: [{ points: [[200, 240], [300, 260]] }] })
  await pick(box.id)
  const note = () => page.evaluate(`/Uses about ([\\d.]+) MB of video memory/.exec(document.body.innerText)?.[1]`)
  const one = Number(await note())
  assert.ok(one > 0, 'the panel says what the paint costs')
  const choices = await page.evaluate(`(() => { const s = [...document.querySelectorAll('select')].find((x) => x.getAttribute('aria-label') === 'Tiles'); if (!s) return 0; s.value = '4'; s.dispatchEvent(new Event('change', { bubbles: true })); return s.options.length })()`)
  assert.equal(choices, 4, 'the Tiles choice has 1, 4, 9 and 16')
  await until(page, `window.__sxpaintTest.scene().getObject(${JSON.stringify(box.id)}).paint.tiles === 4`)
  await sleep(300)
  const four = Number(await note())
  assert.ok(Math.abs(four / one - 4) < 0.2, `four tiles cost four times the memory: ${one} to ${four} MB`)
  await shot('tiles', 'Paint')
  await app.call('undo')
  assert.notEqual(await page.evaluate(`window.__sxpaintTest.scene().getObject(${JSON.stringify(box.id)}).paint.tiles`), 4, 'one undo step')
  return `${one} MB, ${four} MB on four tiles`
})

check('the panel: power is switched by hand and shows the memory in use', async (app) => {
  const { page, pick, press, steps, shot } = await panelHands(app)
  await app.call('new_canvas', { width: 512, height: 512, background: '#ffffff' })
  const ball = await app.call('add_3d_object', { shape: 'sphere', x: 256, y: 256, size: 260, finish: 'gloss' })
  await pick(ball.id)
  const switchTo = async (name) => {
    await press(`[...document.querySelectorAll('[role="group"][aria-label="Power"] button')].find((x) => x.textContent.trim() === ${JSON.stringify(name)})`, `${name} button`)
    return (await app.call('power_3d')).mode
  }
  const before = await steps()
  assert.equal(await switchTo('Gentle'), 'gentle')
  await shot('power', 'Power')
  const line = await page.evaluate(`[...document.querySelectorAll('.three-note')].map((x) => x.textContent).find((x) => /video memory in use/.test(x))`)
  assert.match(line ?? '', /^Other programs come first\. Renders take longer\. (\d+ MB|\d+\.\d GB) of \d+\.\d GB video memory in use\.$/)
  assert.equal(await switchTo('Balanced'), 'balanced')
  assert.equal(await steps(), before, 'the mode belongs to the app, not to the picture')
  return line
})

check('workshop: a script builds parts in named metals, its sizes change it, one undo, errors name the line, no network', async (app) => {
  await app.call('new_canvas', { width: 500, height: 500, background: '#ffffff' })
  const code = [
    "const n = size('bolts', 6, { min: 3, max: 12 })",
    "add(tube(40, 30, 12, { bevel: 1 }), 'Ring', 'carbon-twill')",
    "add(ring(bolt({ d: 4 }).move(35, 0, 6), n), 'Bolts', 'polished titanium')",
    "add(rod(30, 4, { bevel: 0.5 }).cut(text('M' + Math.floor(rand(2, 9)), { size: 14, depth: 2 }).move(0, 0, 1.5)), 'Cap', 'turned black anodised aluminium')",
    "add(rod(8, 9, { bevel: 1 }).move(0, 0, 4), 'Knob', { preset: 'aluminium', metal_finish: 'anodised', color: '#c8440c' })"
  ].join('\n')
  const r = await app.call('build_3d', { name: 'Badge', code })
  assert.equal(r.warnings, undefined, JSON.stringify(r.warnings))
  assert.deepEqual(r.sizes.map((s) => [s.name, s.value]), [['bolts', 6]])
  const objects = async () => (await app.call('get_canvas_info')).objects_3d ?? []
  const had = (await objects()).length
  assert.equal(had, 9)
  const more = await app.call('build_3d', { id: r.id, sizes: { bolts: 8 } })
  assert.equal(more.id, r.id)
  assert.equal((await objects()).length, 11)
  await app.call('undo')
  assert.equal((await objects()).length, 9)
  await expectBridgeError(app.call('build_3d', { code: "const a = 1\nadd(plate([[0, 0]]), 'x')" }), /line 2/)
  await expectBridgeError(app.call('build_3d', { code: "fetch('https://example.com')\nadd(ball(3), 'x')" }), /fetch/)
  assert.equal((await objects()).length, 9, 'a failed build leaves everything as it was')
  return `${r.triangles} triangles`
})

check('studio: light, floor, wall and cameras in one undo step; every side on one sheet; the finish check', async (app) => {
  await app.call('new_canvas', { width: 480, height: 360, background: '#ffffff' })
  await app.call('build_3d', { name: 'Block', code: "add(box(60, 40, 40, { bevel: 2 }), 'Block', 'carbon-twill')\nadd(rod(8, 6, { bevel: 1 }).move(0, 0, 22), 'Button', 'polished brass')" })
  const bare = await app.call('check_finish', {})
  assert.equal(bare.ready, false)
  const line = (r, name) => r.checks.find((c) => c.check === name)
  assert.equal(line(bare, 'studio').ok, false)
  assert.match(line(bare, 'markings').fix, /text\(/)
  const before = await app.call('get_canvas_info')
  const st = await app.call('set_studio', { kind: 'dark' })
  assert.equal(st.cameras.length, 7)
  const info = await app.call('get_canvas_info')
  assert.equal(info.layers.length, before.layers.length + 1)
  assert.equal(line(await app.call('check_finish', {}), 'studio').ok, true)
  // Asked again, it replaces its own things.
  await app.call('set_studio', { kind: 'dark', shuffle: true })
  assert.equal((await app.call('get_canvas_info')).layers.length, info.layers.length)
  await app.call('undo')
  await app.call('undo')
  assert.equal((await app.call('get_canvas_info')).layers.length, before.layers.length, 'one undo step each')
  await app.call('redo')
  const picture = await image(app)
  const sheet = await app.call('render_views', { views: ['front', 'back', 'front'], columns: 3, width: 240, samples: 16, labels: false, wait_seconds: 100 })
  assert.deepEqual(sheet.views, ['Front', 'Back', 'Front'])
  const px = sharp(Buffer.from(sheet.picture, 'base64'))
  // The same view twice: what one picture leaves in the tracer's tables must not show in the next.
  const w = 240, h = 180, gap = 3
  const cell = async (i) => (await px.clone().extract({ left: gap + i * (w + gap), top: gap, width: w, height: h }).removeAlpha().greyscale().resize(24, 18, { kernel: 'lanczos3' }).raw().toBuffer())
  const [a, b, c] = [await cell(0), await cell(1), await cell(2)]
  const off = (p, q) => p.reduce((n, v, i) => n + Math.abs(v - q[i]), 0) / p.length
  assert.ok(off(a, c) < 3, `the front twice differs by ${off(a, c).toFixed(1)}`)
  assert.ok(off(a, b) > off(a, c), 'the back is another picture')
  const d = await difference(picture, await image(app))
  assert.ok(d.mean < 1, `rendering views changed the canvas by ${d.mean.toFixed(2)}`)
  return `${sheet.seconds} s for three`
})

check('near lights: a flat face shows a run of light; an even room looks the same near and far', async (app) => {
  await app.call('new_canvas', { width: 320, height: 240, background: '#000000' })
  await app.call('build_3d', { name: 'Slab', code: "add(box(100, 70, 6, { bevel: 1 }), 'Slab', { preset: 'aluminium', metal_finish: 'satin' })\nadd(form((x, y, z) => sd.blend(sd.ball(x, y, z - 8, 9), sd.box(x, y, z - 4, 20, 6, 2, 1), 4), { min: [-22, -12, 0], max: [22, 12, 19], cell: 1 }), 'Knob', '#d8d8d8')" })
  const look = async (light, quality) => {
    await app.call('set_3d_lighting', { hdri: { path: `studio:${JSON.stringify(light)}` }, shadows: false, intensity: 1 })
    await app.call('set_3d_render', { quality, view: 'standard', exposure: 0, bloom: 0, ...(quality === 'path' ? { samples: 64 } : {}) })
    return image(app, quality === 'path' ? { wait_seconds: 90 } : {})
  }
  // Along a line over the bare part of the slab.
  const run = async (png) => {
    const { data, info } = await sharp(Buffer.from(png, 'base64')).greyscale().raw().toBuffer({ resolveWithObject: true })
    const y = Math.round(info.height * 0.27), v = []
    for (let x = Math.round(info.width * 0.25); x < info.width * 0.75; x++) v.push(data[y * info.width + x])
    return Math.max(...v) - Math.min(...v)
  }
  const even = { sky: 0.5, ground: 0.5, boxes: [] }, box = { sky: 0.02, ground: 0.02, boxes: [{ az: 0, el: 20, w: 60, h: 60, power: 0.8, fade: 0.9 }] }
  const out = []
  for (const quality of ['standard', 'path']) {
    const d = await difference(await look(even, quality), await look({ ...even, near: 2 }, quality))
    assert.ok(d.mean < 1.2, `${quality}: an even room changed by ${d.mean.toFixed(2)}`)
    const far = await run(await look(box, quality)), near = await run(await look({ ...box, near: 2 }, quality))
    assert.ok(near > far + 10, `${quality}: across the slab ${far} far, ${near} near`)
    out.push(`${quality} ${far} to ${near}`)
  }
  return out.join(', ')
})

check('depth of field and clear glass: lines stay crisp behind glass and in focus, and blur far behind', async (app) => {
  await app.call('new_canvas', { width: 480, height: 360, background: '#ffffff' })
  await app.call('build_3d', { name: 'Lines', code: `
const lines = (w, h) => row(box(1, h, 1), Math.floor(w / 2), [2, 0, 0])
add(box(60, 18, 1).move(0, 14, -1), 'Near back', '#e6e6e6'); add(merge(...lines(60, 18)).move(0, 14, -0.4), 'Near lines', '#101010')
add(box(24, 16, 2, { bevel: 0.3 }).move(15, 14, 4), 'Glass', { preset: 'clear-glass', material: { ior: 1.77, roughness: 0, clearcoat: 0, specular: 0.1 } })
add(box(90, 26, 1).move(0, -22, -61), 'Far back', '#e6e6e6'); add(merge(...lines(90, 26)).move(0, -22, -60.4), 'Far lines', '#101010')` })
  await app.call('set_studio', { kind: 'light', floor: false, boxes: [{ az: 0, el: 30, w: 120, h: 90, power: 2, fade: 1 }] })
  const view = { name: 'Lines', at: 'Near back', yaw: 0, pitch: 0, lens: 70, fill: 0.9 }
  const look = async (extra) => sharp(Buffer.from((await app.call('render_views', { views: [{ ...view, ...extra }], width: 480, samples: 32, labels: false, wait_seconds: 100 })).picture, 'base64')).greyscale().raw().toBuffer({ resolveWithObject: true })
  // How much light and dark take turns along the rows of an area, against its brightness.
  const crisp = ({ data, info }, x0, x1, y0, y1) => {
    let n = 0, sum = 0, dev = 0
    for (const pass of [0, 1]) for (let y = Math.round(y0 * info.height); y < y1 * info.height; y++) for (let x = Math.round(x0 * info.width); x < x1 * info.width; x++) {
      const v = data[(y * info.width + x) * info.channels]
      if (pass) dev += (v - sum / n) ** 2
      else { sum += v; n++ }
    }
    return Math.sqrt(dev / n) / (sum / n)
  }
  const sharpOne = await look({}), soft = await look({ blur: 0.15, focus: 'Near lines' })
  const bare = (p) => crisp(p, 0.12, 0.42, 0.46, 0.54), glass = (p) => crisp(p, 0.62, 0.8, 0.46, 0.54), far = (p) => crisp(p, 0.2, 0.8, 0.88, 0.96)
  const said = `bare ${bare(sharpOne).toFixed(2)}, glass ${glass(sharpOne).toFixed(2)}, far ${far(sharpOne).toFixed(2)}; blurred ${bare(soft).toFixed(2)}, ${glass(soft).toFixed(2)}, ${far(soft).toFixed(2)}`
  assert.ok(glass(sharpOne) > bare(sharpOne) * 0.6, said)
  assert.ok(bare(soft) > bare(sharpOne) * 0.8, said)
  assert.ok(glass(soft) > glass(sharpOne) * 0.7, said)
  assert.ok(far(sharpOne) > 0.25 && far(soft) < far(sharpOne) * 0.5, said)
  await assert.rejects(app.call('set_studio', { boxes: [{ az: 'left' }] }), /az must be a number/)
  await assert.rejects(app.call('render_views', { views: [{ name: 'x', yaw: 0, blur: 0.1, focus: 'Nothing' }], wait_seconds: 30 }), /Nothing/)
  return said
})

/** The graph on an object as explain_geometry tells it. */
const graphOf = async (app, id) => (await app.call('explain_geometry', { id })).graph
const tellOf = (app, id) => app.call('explain_geometry', { id })
/** Types into the add menu and takes the first answer. */
async function pickNode(page, words) {
  await until(page, `!!document.querySelector('.geo-add__find')`)
  await page.send('Input.insertText', { text: words })
  await until(page, `document.querySelector('.geo-add__find').value === ${JSON.stringify(words)}`)
  await page.key('Enter')
  await until(page, `!document.querySelector('.geo-add')`)
}

check('geometry nodes editor: a stone garden built by hand with the mouse and keys, sliders, loops, groups, one undo step each', async (app) => {
  const page = await app.page()
  const pause = (ms) => new Promise((r) => setTimeout(r, ms))
  await app.call('new_canvas', { width: 640, height: 480, background: '#d9d6d0' })
  const dish = await app.call('add_3d_object', { shape: 'cylinder', x: 320, y: 190, width: 360, height: 26, depth: 360, color: '#a58a6c', finish: 'matte', rotation: { x: 34, y: 0, z: 0 } })
  await page.evaluate(`window.__sxpaintTest.three.setState({ selectedId: ${JSON.stringify(dish.id)}, picked: [] })`)
  await page.evaluate(`window.__sxpaintTest.run('3d.geometry-nodes')`)
  await until(page, `document.querySelectorAll('.geo-node').length === 2`)
  const steps = () => page.evaluate('window.__sxpaintTest.editor.history.index')
  const out = (n, s) => page.centreOf(`[data-node="${n}"][data-output="${s}"]`), into = (n, s) => page.centreOf(`[data-node="${n}"][data-input="${s}"]`)
  const wire = async (a, b) => {
    await page.drag([[a.x, a.y], [(a.x + b.x) / 2, (a.y + b.y) / 2], [b.x, b.y]], { screen: true })
    await pause(60)
  }
  const area = await page.evaluate(`(() => { const r = document.querySelector('.nodes__area').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } })()`)
  // Room to work: smaller, and the two ends apart.
  await page.click(area.left + 20, area.bottom - 20, { screen: true })
  for (let i = 0; i < 4; i++) await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: area.left + 60, y: area.top + 60, deltaX: 0, deltaY: 100 })
  await pause(120)
  const moveTo = async (id, x, y) => {
    const h = await page.centreOf(`[data-node-id="${id}"] .nodes__title`)
    await page.drag([[h.x, h.y], [(h.x + x) / 2, (h.y + y) / 2], [x, y]], { screen: true })
    await pause(60)
  }
  await moveTo('in', area.left + 70, area.top + 40)
  await moveTo('out', area.right - 90, area.top + 40)
  // A wire dropped in the open asks for what it fits.
  const g0 = await out('in', 'Geometry')
  await wire(g0, { x: area.left + 210, y: area.top + 140 })
  await pickNode(page, 'scatter')
  await until(page, `!!document.querySelector('[data-node-id="scatter"]')`)
  assert.ok((await graphOf(app, dish.id)).links.includes('in.Geometry > scatter.geometry'), 'the node picked off a loose wire is wired up')
  await wire(await out('scatter', 'geometry'), { x: area.left + 420, y: area.top + 100 })
  await pickNode(page, 'copy onto')
  await until(page, `!!document.querySelector('[data-node-id="instance_on_points"]')`)
  // Shift+A at the pointer.
  await page.click(area.left + 70, area.bottom - 130, { screen: true })
  await page.key('A', { code: 'KeyA', modifiers: ['shift'] })
  await pickNode(page, 'ico')
  await until(page, `document.querySelectorAll('.geo-node').length === 5`)
  const ball = await page.evaluate(`[...document.querySelectorAll('.geo-node')].at(-1).dataset.nodeId`)
  await wire(await out(ball, 'geometry'), await into('instance_on_points', 'instance'))
  // Both in the result: a join takes several wires.
  await wire(await out('instance_on_points', 'geometry'), { x: area.left + 620, y: area.top + 60 })
  await pickNode(page, 'join')
  await wire(await out('in', 'Geometry'), await into('join', 'geometry'))
  const h0 = await steps()
  await wire(await out('join', 'geometry'), await into('out', 'Geometry'))
  assert.equal(await steps(), h0 + 1, 'a wire is one undo step')
  let told = await tellOf(app, dish.id)
  assert.equal(told.graph.links.filter((l) => l.endsWith('> join.geometry')).length, 2, `join has two wires: ${told.graph.links}`)
  assert.equal(told.result.copies, 200, JSON.stringify(told.result))
  // Typing a number (a sum) into a node.
  const box = async (node, label) => page.centreOf(`[data-node-id="${node}"] .geo-num[aria-label="${label}"]`)
  const type = async (at, text) => {
    await page.click(at.x, at.y, { screen: true })
    await pause(60)
    await page.send('Input.insertText', { text })
    await page.key('Enter')
    await pause(80)
  }
  const size = await page.evaluate(`document.querySelector('[data-node-id="${ball}"] .geo-num').getAttribute('aria-label')`)
  await type(await box(ball, size), '36/4')
  const radius = (await graphOf(app, dish.id)).nodes.find((n) => n.id === ball).values
  assert.equal(Object.values(radius)[0], 9, `36/4 is 9: ${JSON.stringify(radius)}`)
  // The last dot of the inputs makes a new one: a slider on the object.
  await wire(await out('in', '+'), await into('scatter', 'count'))
  told = await tellOf(app, dish.id)
  assert.ok(told.graph.inputs.some((p) => p.name === 'How many' && p.kind === 'int'), JSON.stringify(told.graph.inputs))
  await until(page, `!!document.querySelector('.geo-step')`)
  await until(page, `!!document.querySelector('.geo-step .slider__track')`)
  await page.evaluate(`document.querySelector('.geo-step .slider__track').scrollIntoView({ block: 'center' })`)
  await pause(80)
  const track = await page.evaluate(`(() => { const r = document.querySelector('.geo-step .slider__track').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width } })()`)
  const h1 = await steps()
  await page.drag([[track.x + track.w * 0.3, track.y], [track.x + track.w * 0.35, track.y], [track.x + track.w * 0.4, track.y]], { screen: true, stepMs: 1100 })
  await pause(120)
  assert.equal(await steps(), h1 + 1, 'dragging a slider is one undo step, however long it is held still')
  told = await tellOf(app, dish.id)
  const n1 = told.inputs.find((p) => p.name === 'How many').value
  assert.ok(n1 > 0 && n1 < 200 && told.result.copies === n1, `the slider sets the copies: ${n1}, ${told.result.copies}`)
  // Scrubbing a label on a node: live, one undo step.
  await page.click(area.left + 20, area.bottom - 20, { screen: true })
  const lab = await page.centreOf(`[data-node-id="${ball}"] .nodes__scrub`), h2 = await steps(), live = []
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: lab.x, y: lab.y, button: 'left', buttons: 1, clickCount: 1 })
  for (let i = 1; i <= 5; i++) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lab.x + i * 14, y: lab.y, button: 'left', buttons: 1 })
    await pause(90)
    live.push(await page.evaluate(`document.querySelector('[data-node-id="${ball}"] .geo-num').value`))
  }
  assert.equal(await steps(), h2, 'no undo step while scrubbing')
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: lab.x + 70, y: lab.y, button: 'left', buttons: 0, clickCount: 1 })
  await pause(100)
  assert.equal(await steps(), h2 + 1)
  assert.ok(new Set(live).size >= 4, `the number follows: ${live}`)
  // Random sizes, off the size input backwards.
  await wire(await into('instance_on_points', 'scale'), { x: area.left + 380, y: area.bottom - 60 })
  await pickNode(page, 'random value')
  await until(page, `!!document.querySelector('[data-node-id="random_value"]')`)
  assert.ok((await graphOf(app, dish.id)).links.some((l) => l.startsWith('random_value.') && l.endsWith('> instance_on_points.scale')), 'a node picked off an input feeds it')
  // M turns a node off, and back on.
  const at = async (id) => page.centreOf(`[data-node-id="${id}"] .nodes__title`)
  const click = async (id, modifiers) => {
    const p = await at(id)
    await page.click(p.x, p.y, { screen: true, modifiers })
    await pause(50)
  }
  await click('random_value')
  await page.key('m')
  await pause(60)
  assert.equal((await graphOf(app, dish.id)).nodes.find((n) => n.id === 'random_value').off, true)
  await page.key('m')
  await pause(60)
  // What one node makes, on the canvas.
  const whole = await image(app)
  await click(ball, ['ctrl', 'shift'])
  await until(page, `!!document.querySelector('.geo-node.is-shown')`)
  await pause(200)
  assert.ok(!isSame(await difference(whole, await image(app))), 'showing one node changes the picture')
  await page.evaluate(`document.querySelector('.geo__eye').click()`)
  await pause(200)
  assert.ok(isSame(await difference(whole, await image(app))), 'and showing the result again brings it back')
  // Two nodes into a group, in and out of it.
  await click(ball)
  await click('random_value', ['shift'])
  await page.key('g', { modifiers: ['ctrl'] })
  await until(page, `!!document.querySelector('[data-node-id="group"]')`)
  assert.equal((await graphOf(app, dish.id)).groups.length, 1)
  await page.key('Tab')
  await until(page, `!!document.querySelector('[data-node-id="${ball}"]') && !document.querySelector('[data-node-id="scatter"]')`)
  await page.key('Escape')
  await until(page, `!!document.querySelector('[data-node-id="scatter"]')`)
  assert.ok(isSame(await difference(whole, await image(app))), 'grouping changes nothing in the picture')
  // Copy, paste, delete, undo.
  const count = () => page.evaluate(`document.querySelectorAll('.geo-node').length`), c0 = await count()
  await click('group')
  await page.key('c', { modifiers: ['ctrl'] })
  await page.key('v', { modifiers: ['ctrl'] })
  await until(page, `document.querySelectorAll('.geo-node').length === ${c0 + 1}`)
  await page.key('Delete')
  await until(page, `document.querySelectorAll('.geo-node').length === ${c0}`)
  await app.call('undo', {})
  await until(page, `document.querySelectorAll('.geo-node').length === ${c0 + 1}`)
  await app.call('undo', {})
  await until(page, `document.querySelectorAll('.geo-node').length === ${c0}`)
  // A wire that would go round in a circle is refused in plain words.
  await wire(await out('join', 'geometry'), await into('scatter', 'geometry'))
  await until(page, `/circle/.test(document.querySelector('.nodes__note')?.textContent ?? '')`)
  if (process.env.SXPAINT_SHOTS) writeFileSync(join(root, '.test', 'geo', 'out', 'ui-garden.png'), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  await page.evaluate(`document.querySelector('.geo [aria-label="Close the node editor"]').click()`)
  await until(page, `!document.querySelector('.geo')`)
  // The AI goes on with the same graph: sizes and stone colours, inside the group made by hand.
  const id = (await graphOf(app, dish.id)).groups[0].id
  await app.call('geometry_nodes', { id: dish.id, ops: [
    { op: 'set', in: id, node: 'random_value', values: { min: [0.7, 0.35, 0.7], max: [2.2, 1.1, 2] } },
    { op: 'set', node: 'scatter', values: { mode: 'even', distance: 24 } },
    { op: 'add', type: 'set_material', id: 'stone', values: { color: '#b4b8ba', finish: 'matte' } },
    { op: 'add', type: 'random_value', id: 'shade', values: { data: 'color', from: '#8b8f92', to: '#ffffff' } },
    { op: 'add', type: 'set_color', id: 'paint' },
    { op: 'disconnect', link: 'instance_on_points.geometry > join.geometry' },
    { op: 'connect', links: ['instance_on_points.geometry > paint.geometry', 'shade.value > paint.color', 'paint.geometry > stone.geometry', 'stone.geometry > join.geometry'] }
  ] })
  return golden('geo-garden', await image(app))
})

check('geometry nodes in use: three sizes, keyed sliders, copies kept as copies in files, assets, unwrapped and turned into models', async (app) => {
  const page = await app.page()
  const objects = () => page.evaluate('window.__sxpaintTest.scene().objects.map((o) => ({ id: o.id, shape: o.shape, graph: o.modifiers?.[0]?.graph, size: o.size }))')
  await app.call('new_canvas', { width: 640, height: 400, background: '#cfd3d6', discard_unsaved: true })
  // One graph on three things of different sizes and shapes.
  const made = []
  for (const [shape, size, x] of [['cube', { width: 120, height: 175, depth: 105 }, 130], ['sphere', { size: 160 }, 325], ['cylinder', { width: 112, height: 215, depth: 112 }, 510]]) {
    const o = await app.call('add_3d_object', { shape, x, y: 200, ...size, color: '#8f9aa3', finish: 'satin-metal' })
    const r = await app.call('geometry_nodes', { id: o.id, ready: 'panels', inputs: { Panel: 14, Depth: 4, Rim: 1.4 } })
    assert.ok(!r.result.notes, JSON.stringify(r.result))
    assert.ok(r.result.faces > 1000, `${shape}: ${JSON.stringify(r.result)}`)
    made.push(o.id)
  }
  const three = await golden('geo-panels', await image(app))
  assert.equal(new Set((await objects()).map((o) => o.graph)).size, 1, 'they run one graph')
  const told = await app.call('geometry_nodes', { id: made[0], ops: [{ op: 'input', name: 'Panel', input: { name: 'Plate', kind: 'float', default: 24, min: 2, max: 400 } }] })
  assert.equal(told.shared_with.length, 2)
  assert.equal(new Set((await objects()).map((o) => o.graph)).size, 1, 'a change reaches all three')
  await app.call('geometry_nodes', { id: made[0], own: true, ops: [{ op: 'set', node: 'lift', values: { scale: 0.4 } }] })
  assert.equal(new Set((await objects()).map((o) => o.graph)).size, 2, 'unless one gets its own')

  // A slider with keyframes; the panel's slider keys the playhead's time.
  await app.call('new_canvas', { width: 480, height: 320, background: '#cfd3d6', discard_unsaved: true })
  const f = await app.call('geometry_nodes', { ready: 'bolts', x: 240, y: 160, rotation: { x: 60, y: 20 } })
  const count = async (time) => {
    await app.call('get_canvas_image', { time })
    return page.evaluate(`window.__sxpaintTest.scene().graphState(${JSON.stringify(f.id)}, ${JSON.stringify(f.step)}).result.counts.copies ?? 0`)
  }
  const input = f.inputs.find((p) => p.kind === 'int' && p.name !== 'Seed')
  // An open timeline draws the playhead's moment again after each picture, and the counts are read from that.
  await app.call('set_timeline', { duration: 2, fps: 24, time: 0, show: false })
  await app.call('animate_layer', { keyframes: [{ object: f.id, input: input.name, time: 0, value: 4, easing: 'linear' }, { object: f.id, input: input.name, time: 2, value: 12, easing: 'linear' }] })
  const [n0, n1, n2] = [await count(0), await count(1), await count(2)]
  assert.ok(n1 / n0 === 2 && n2 / n0 === 3, `4, 8, then 12 bolts: ${[n0, n1, n2]}; ${await page.evaluate(`(() => { const T = window.__sxpaintTest, m = T.motion.useMotion.getState(); return JSON.stringify({ time: m.time, playing: m.playing, autoKey: m.autoKey, doc: T.editor.motion, tracks: T.editor.layers.map((l) => l.motion?.tracks) }) })()`)}`)
  await assert.rejects(app.call('animate_layer', { keyframes: [{ object: f.id, input: 'Nothing', time: 0, value: 4 }] }), /Nothing/)
  // Dragging a keyed slider in the panel puts a key at the playhead.
  await app.call('set_timeline', { show: true, time: 1 })
  await page.evaluate(`window.__sxpaintTest.three.setState({ selectedId: ${JSON.stringify(f.id)}, picked: [] })`)
  await until(page, `!!document.querySelector('.geo-step .slider__track')`)
  const spot = await page.evaluate(`(() => {
    const e = [...document.querySelectorAll('.geo-step .slider__track')].find((t) => t.closest('.geo-step') && (t.closest('.slider')?.textContent ?? '').includes(${JSON.stringify(input.name)}))
    if (!e) return null
    e.scrollIntoView({ block: 'center' })
    const r = e.getBoundingClientRect()
    return { x: r.left, y: r.top + r.height / 2, w: r.width }
  })()`)
  assert.ok(spot, 'the slider is in the panel')
  const track = () => page.evaluate(`Object.values(window.__sxpaintTest.editor.layers.find((l) => l.motion && Object.keys(l.motion.tracks).length).motion.tracks)[0].map((k) => [k.t, k.v])`)
  await page.drag([[spot.x + spot.w * 0.3, spot.y], [spot.x + spot.w * 0.5, spot.y], [spot.x + spot.w * 0.7, spot.y]], { screen: true, stepMs: 900 })
  const after = await track()
  assert.equal(after.length, 3, JSON.stringify(after))
  assert.ok(Math.abs(after[1][0] - 1) < 0.05 && after[1][1] !== 8, JSON.stringify(after))
  await app.call('undo', {})
  assert.equal((await track()).length, 2, 'one undo takes the key away')
  await app.call('set_timeline', { show: false, time: 0 })
  await app.call('duplicate_layer', {})
  const keys = await page.evaluate('window.__sxpaintTest.editor.layers.flatMap((l) => Object.keys(l.motion?.tracks ?? {}))')
  assert.equal(keys.length, 2)
  assert.notEqual(keys[0], keys[1], 'the copy is keyed under its own name')
  await app.call('undo', {})

  // Files: copies stay copies, or are written out for programs that know none.
  await app.call('new_canvas', { width: 480, height: 320, background: '#cfd3d6', discard_unsaved: true })
  const fence = await app.call('geometry_nodes', { ready: 'fence', x: 240, y: 160, size: 400 })
  const small = await app.call('export_3d', { path: work('geo', 'fence.glb') }), full = await app.call('export_3d', { path: work('geo', 'fence-full.glb'), copies: 'meshes' })
  const j = glbJson(work('geo', 'fence.glb')), k = glbJson(work('geo', 'fence-full.glb'))
  assert.ok(j.extensionsUsed.includes('EXT_mesh_gpu_instancing'))
  assert.ok(!(k.extensionsUsed ?? []).includes('EXT_mesh_gpu_instancing'))
  assert.equal(small.triangles, full.triangles)
  assert.ok(small.bytes < full.bytes, `${small.bytes} < ${full.bytes}`)
  const stl = await app.call('export_3d', { path: work('geo', 'fence.stl') })
  assert.equal(stl.triangles, full.triangles)
  const back = await app.call('import_3d', { path: work('geo', 'fence.glb'), x: 240, y: 80, size: 200 })
  assert.equal(back.triangles, full.triangles)
  await app.call('undo', {})

  // Kept as an asset with its graph.
  await app.call('save_asset', { name: 'Test fence', ids: [fence.id] })
  await app.call('place_asset', { asset: 'Test fence', x: 240, y: 260, size: 300 })
  const list = await objects()
  assert.equal(list.length, 2)
  assert.ok(list[1].graph, 'the placed one still has its sliders')
  await app.call('undo', {})

  // From nodes to work by hand: unwrapped, cut finer, and as models with their own materials.
  const flat = await app.call('unwrap_uv', { id: fence.id, wait: 60 })
  assert.equal(flat.triangles, full.triangles)
  assert.equal((await objects())[0].shape, 'mesh')
  await app.call('undo', {})
  const real = await app.call('geometry_nodes', { id: fence.id, real: true })
  assert.equal(real.triangles, full.triangles)
  assert.ok((await objects()).every((o) => o.shape === 'mesh' && !o.graph))
  await app.call('undo', {})
  assert.ok((await objects())[0].graph, 'one undo brings the graph back')
  return three
})

check('MCP server reports versions and lists the new tools', async () => {
  const mcp = startMcp()
  try {
    await mcp.init()
    const { tools } = await mcp.listTools()
    const names = tools.map((t) => t.name)
    for (const t of ['get_version', 'get_job', 'cancel_job', 'set_3d_render', 'group_3d_objects', 'ungroup_3d', 'add_3d_light', 'update_3d_light', 'set_3d_view', 'add_3d_camera', 'update_3d_camera', 'add_modifier', 'update_modifier', 'remove_modifier', 'add_curve', 'set_material', 'save_material', 'render_3d', 'import_3d', 'export_3d', 'save_asset', 'place_asset', 'list_assets', 'blender_render', 'blender_process', 'unwrap_uv', 'paint_3d', 'bake_3d', 'edit_mesh', 'sculpt_3d', 'constrain_3d', 'shape_keys_3d', 'rig_3d', 'clips_3d', 'soundtrack', 'simulate', 'add_particles', 'batch', 'export_web_component', 'check_print', 'edit_sequence', 'get_sequence', 'game_version_3d', 'character_3d', 'surface_3d', 'cut_panel', 'check_surface', 'power_3d', 'build_3d', 'set_studio', 'render_views', 'check_finish', 'geometry_nodes', 'explain_geometry', 'list_geometry_nodes']) assert.ok(names.includes(t), `tools/list lacks ${t}`)
    const res = await mcp.callTool('get_version')
    const report = JSON.parse(res.content[0].text)
    assert.equal(report.in_step, true, JSON.stringify(report))
    assert.deepEqual(report.tools_missing_here, [])
    assert.deepEqual(report.tools_missing_in_app, [])
    const info = await mcp.callTool('get_canvas_info')
    assert.equal(info.content.length, 1, 'an in-step server should add no version note')
    return `server ${report.server_version}, app ${report.app_version}, ${names.length} tools`
  } finally {
    mcp.close()
  }
})

check('the 3D space flies round a scene and moves things in it', async (app) => {
  await app.call('new_canvas', { width: 900, height: 600, discard_unsaved: true })
  const page = await app.page()
  const get = (code) => page.evaluate(`JSON.stringify((() => { const T = __sxpaintTest, s = T.space(), S = T.scene(); return ${code} })() ?? null)`).then(JSON.parse)
  const rest = (ms = 60) => new Promise((r) => setTimeout(r, ms))
  const key = async (k, code, ...modifiers) => { await page.key(k, { code, modifiers }); await rest() }
  const middle = async (points, modifiers = 0) => {
    const send = (type, [x, y], o) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'middle', modifiers, ...o })
    await send('mousePressed', points[0], { buttons: 4, clickCount: 1 })
    for (const p of points.slice(1)) await send('mouseMoved', p, { buttons: 4 })
    await send('mouseReleased', points.at(-1), { buttons: 0, clickCount: 1 })
    await rest()
  }
  /** Where a world point shows in the window. */
  const onScreen = (v) => get(`(() => { const b = document.querySelector('.space').getBoundingClientRect(), w = new s.fly.focus.constructor(${v.x}, ${v.y}, ${v.z}).project(s.eye()); return { x: b.left + (w.x + 1) / 2 * b.width, y: b.top + (1 - w.y) / 2 * b.height } })()`)
  const under = (x, y) => get(`(() => { const b = document.querySelector('.space').getBoundingClientRect(); return s.pickAt(${x} - b.left, ${y} - b.top) })()`)
  try {
    await page.evaluate(`__sxpaintTest.run('3d.space')`)
    await rest(400)
    assert.deepEqual(await get(`[S.objects.map((o) => o.name), S.lights.length]`), [['Cube'], 1], 'an empty document starts with a cube and a light')
    const c = await page.centreOf('.space'), start = await get(`S.objects[0].position`)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y })

    // Turning, and what is under the pointer staying there while zooming and sliding.
    const yaw = await get(`s.fly.yaw`)
    await middle([[c.x, c.y], [c.x + 40, c.y + 10], [c.x + 90, c.y + 20]])
    assert.ok(Math.abs((await get(`s.fly.yaw`)) - yaw) > 0.1, 'the middle button turns the view')
    await key('Home', 'Home')
    for (let i = 0; i < 60 && (i < 2 || (await get(`!!s.move`))); i++) await rest(50) // The glide there.
    const at = await onScreen({ x: 0, y: 0, z: 0 }), hit = await under(at.x, at.y)
    assert.ok(hit.id && hit.at, 'the cube is found under the pointer')
    for (let i = 0; i < 5; i++) await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: -120 })
    await rest(100)
    let p = await onScreen(hit.at)
    assert.ok(Math.hypot(p.x - at.x, p.y - at.y) < 2, `zooming keeps the point under the pointer: ${JSON.stringify([p, at])}`)
    await middle([[at.x, at.y], [at.x + 60, at.y + 30]], 8)
    p = await onScreen(hit.at)
    assert.ok(Math.hypot(p.x - at.x - 60, p.y - at.y - 30) < 2, 'sliding takes the point along')

    // Keys: along an axis by a typed number, put back, undone.
    await page.click(p.x, p.y)
    await key('g', 'KeyG')
    await key('z', 'KeyZ')
    for (const d of '50') await key(d, `Digit${d}`)
    await key('Enter', 'Enter')
    assert.ok(Math.abs((await get(`S.objects[0].position.y`)) - start.y + 50) < 0.01, 'G Z 50 lifts it 50')
    await key('r', 'KeyR')
    await key('z', 'KeyZ')
    for (const d of '90') await key(d, `Digit${d}`)
    await key('Escape', 'Escape')
    assert.ok(Math.abs(await get(`S.objects[0].rotation.y`)) < 1e-6, 'Escape puts it back')
    await key('z', 'KeyZ', 'ctrl')
    assert.ok(Math.abs((await get(`S.objects[0].position.y`)) - start.y) < 0.01, 'one undo step')

    // Every look draws a different picture; the axes line up with the ball.
    const looks = {}
    for (const look of ['grey', 'lines', 'colour']) {
      await page.evaluate(`document.querySelector('[data-look=${look}]').click()`)
      await rest(300)
      looks[look] = await page.evaluate(`document.querySelector('.space__canvas').toDataURL()`)
    }
    assert.equal(new Set(Object.values(looks)).size, 3)
    await key('3', 'Numpad3')
    await rest(300)
    const side = await get(`({ ortho: s.fly.ortho, yaw: s.fly.yaw, pitch: s.fly.pitch })`)
    assert.ok(side.ortho && Math.abs(side.yaw - Math.PI / 2) < 1e-6 && Math.abs(side.pitch) < 1e-6, JSON.stringify(side))
    const ms = await get(`s.stats.ms`)

    // Back on the canvas the picture is the camera's.
    await page.evaluate(`__sxpaintTest.run('3d.space')`)
    await rest(300)
    assert.ok(!(await page.evaluate(`!!document.querySelector('.space')`)))
    const pic = await app.call('get_canvas_image', {})
    assert.ok(pic, 'the canvas still draws')
    return `a frame in ${ms.toFixed(1)} ms`
  } finally {
    await page.evaluate(`(__sxpaintTest.spaceUi.getState().open && __sxpaintTest.run('3d.space'), __sxpaintTest.spaceUi.getState().set({ look: 'grey' }), 1)`)
  }
})

check('the 3D space has a tab for each kind of work, with the tools in it', async (app) => {
  await app.call('new_canvas', { width: 900, height: 600, discard_unsaved: true })
  const page = await app.page()
  const get = (code) => page.evaluate(`JSON.stringify((() => { const T = __sxpaintTest, s = T.space(), S = T.scene(), st = T.three.getState(); return ${code} })() ?? null)`).then(JSON.parse)
  const rest = (ms = 60) => new Promise((r) => setTimeout(r, ms))
  const until = async (code, what) => {
    for (let i = 0; i < 100; i++) {
      if (await get(code)) return
      await rest(50)
    }
    assert.fail(`${what}: ${JSON.stringify(await get(`({ mode: st.mode, pick: st.editPick, status: T.spaceUi.getState().status, shape: S.objects[0].shape, height: S.objects[0].size.h, toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent) })`))}`)
  }
  const key = async (k, code, ...modifiers) => { await page.key(k, { code, modifiers }); await rest() }
  const typed = async (text) => { for (const d of text) await key(d, d === '.' ? 'Period' : `Digit${d}`) }
  const mouse = (type, p, o = {}) => page.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...o })
  const hover = async (p) => { await mouse('mouseMoved', p); await rest(40) }
  const drag = async (...way) => {
    await mouse('mouseMoved', way[0])
    await mouse('mousePressed', way[0], { button: 'left', buttons: 1, clickCount: 1 })
    for (const p of way.slice(1)) { await mouse('mouseMoved', p, { button: 'left', buttons: 1 }); await rest(15) }
    await mouse('mouseReleased', way.at(-1), { button: 'left', buttons: 0, clickCount: 1 })
    await rest(80)
  }
  const press = async (selector) => { await drag(await page.centreOf(selector)) }
  const tab = async (id) => { await press(`[data-tab=${id}]`); await rest(250) }
  /** A place on the cube (each -0.5 to 0.5), in the window. */
  const on = (x, y, z) => get(`(() => { const b = document.querySelector('.space').getBoundingClientRect(), q = S.shownBox(S.objects[0].id), w = q.min.clone().lerp(q.max, 0.5); w.set(q.min.x + (q.max.x - q.min.x) * (${x} + 0.5), q.min.y + (q.max.y - q.min.y) * (${y} + 0.5), q.min.z + (q.max.z - q.min.z) * (${z} + 0.5)).project(s.eye()); return { x: b.left + (w.x + 1) / 2 * b.width, y: b.top + (1 - w.y) / 2 * b.height } })()`)
  const by = (p, x, y) => ({ x: p.x + x, y: p.y + y })
  const mesh = async () => (await app.call('get_canvas_info', {})).objects_3d[0]
  const height = () => get(`S.objects[0].size.h`), faces = async () => (await mesh()).mesh?.faces
  try {
    await page.evaluate(`__sxpaintTest.run('3d.space')`)
    await rest(400)

    assert.equal(await get(`S.objectMesh(S.objects[0].id).geometry.getAttribute('position').count`), 24, 'the start cube is as sharp as its edit frame')

    // Modeling: a face picked, pulled out, and back; inset; an edge bevelled in strips; a cut.
    await tab('modeling')
    assert.equal(await get(`st.mode`), 'edit')
    const top = await on(0, 0.5, 0), tall = await height()
    await hover(top)
    await key('3', 'Digit3')
    await drag(top)
    await key('e', 'KeyE')
    await typed('60')
    await key('Enter', 'Enter')
    await until(`Math.abs(S.objects[0].size.h - ${tall + 60}) < 0.01`, 'E 60 pulls the top out')
    assert.equal(await faces(), 10, 'the pulled-out top has four new sides')
    await key('z', 'KeyZ', 'ctrl')
    assert.equal(await height(), tall, 'one undo step')
    await hover(top)
    await drag(top)
    await key('i', 'KeyI')
    await typed('30')
    await key('Enter', 'Enter')
    await until(`S.objects[0].shape === 'mesh'`, 'I insets')
    assert.equal(await faces(), 10, 'the inset face has four round it')
    await key('g', 'KeyG')
    await key('z', 'KeyZ')
    await typed('20')
    await key('Escape', 'Escape')
    assert.equal(await height(), tall, 'Escape puts the face back')
    await key('z', 'KeyZ', 'ctrl')
    await key('2', 'Digit2')
    const edge = await on(0, 0.5, 0.5)
    await drag(edge)
    await key('b', 'KeyB', 'ctrl')
    await typed('40')
    await mouse('mouseWheel', edge, { deltaX: 0, deltaY: -120 })
    const strips = +/(\d+) strips/.exec(await get(`T.spaceUi.getState().status`))?.[1]
    await key('Enter', 'Enter')
    await until(`S.objects[0].shape === 'mesh'`, 'Ctrl+B bevels')
    assert.equal(await faces(), 6 + strips, 'a strip each, and clean sides')
    await key('z', 'KeyZ', 'ctrl')
    const side = await on(0.2, 0.1, 0.5)
    await hover(side)
    await key('r', 'KeyR', 'ctrl')
    await hover(by(side, 2, 0))
    await drag(by(side, 2, 0))
    await until(`S.objects[0].shape === 'mesh'`, 'Ctrl+R cuts')
    assert.equal(await faces(), 10, 'the cut goes round four sides')

    // Sculpting pushes the surface, and gives a plain cube the points for it.
    await tab('sculpting')
    assert.equal(await get(`st.mode`), 'sculpt')
    await drag(top, by(top, 20, 2), by(top, 40, 4), by(top, 60, 6))
    await until(`S.objects[0].size.h > ${tall + 1}`, 'the brush raised the top')
    assert.ok((await faces()) > 1000)

    // The flat picture: laid out with its proportions kept, moved with the mouse, undone.
    await tab('uv')
    await press('.uvs__unwrap')
    await until(`!document.querySelector('.uvs__unwrap').disabled && !!S.objectMesh(S.objects[0].id).geometry.attributes.uv`, 'Unwrap')
    await rest(200)
    const uv = () => get(`(() => { const a = S.objectMesh(S.objects[0].id).geometry.attributes.uv.array; let n = 0; for (let i = 0; i < a.length; i++) n = (n * 31 + Math.round(a[i] * 1e4)) | 0; return n })()`), was = await uv()
    const flat = await page.centreOf('.uvs__canvas')
    await hover(flat)
    await key('a', 'KeyA')
    await key('s', 'KeyS')
    await typed('.5')
    await key('Enter', 'Enter')
    await rest(300)
    assert.notEqual(await uv(), was, 'the layout went smaller')
    await key('z', 'KeyZ', 'ctrl')
    await rest(200)
    assert.equal(await uv(), was, 'and back')

    // Painting on the model.
    await tab('paint')
    assert.equal(await get(`st.mode`), 'paint')
    const spot = await on(0, 0.4, 0.5)
    await drag(spot, by(spot, 15, 10), by(spot, 30, 20))
    await until(`(S.objects[0].paint?.layers ?? []).some((l) => l.paint)`, 'the stroke is on the model')

    // Nodes: the editors stand under the view and stay there.
    await tab('shading')
    assert.equal(await get(`st.mode`), 'select')
    await press('.space-strip .btn')
    await until(`!!document.querySelector('.app > .nodes') && !!S.objects[0].material?.nodes`, 'the material has nodes')
    const box = await get(`(() => { const a = document.querySelector('.app > .nodes').getBoundingClientRect(), b = document.querySelector('.space').getBoundingClientRect(); return [a.top - b.bottom, a.left - b.left] })()`)
    assert.ok(Math.abs(box[0]) < 2 && Math.abs(box[1]) < 2, `under the view: ${box}`)
    await tab('nodes')
    await press('.space-strip .btn')
    await until(`!!document.querySelector('.app > .nodes.geo') && S.objects[0].modifiers?.length === 1`, 'the object has geometry nodes')
    await tab('layout')
    assert.ok(await get(`!document.querySelector('.app > .nodes, .space-strip, .uvs')`))

    // Keys go through the tabs and the modes, and Shift+A still adds.
    await hover(await page.centreOf('.space'))
    await key('PageDown', 'PageDown', 'ctrl')
    assert.equal(await get(`T.spaceUi.getState().tab`), 'modeling')
    await key('PageUp', 'PageUp', 'ctrl')
    await key('Tab', 'Tab')
    assert.equal(await get(`T.three.getState().mode`), 'edit')
    await key('Tab', 'Tab')
    assert.equal(await get(`T.three.getState().mode`), 'select')
    await key('A', 'KeyA', 'shift')
    assert.ok(await get(`!!document.querySelector('.popover .picker-grid__item')`), 'Shift+A opens Add')
    await key('Escape', 'Escape')

    // Leaving takes all of it away.
    await tab('sculpting')
    await page.evaluate(`__sxpaintTest.run('3d.space')`)
    await rest(200)
    assert.equal(await get(`T.three.getState().mode`), 'select')
    assert.ok(await get(`!document.querySelector('.space, .space-tabs, .uvs')`))
    return `${strips} strips on the edge`
  } finally {
    await page.evaluate(`(__sxpaintTest.spaceUi.getState().open && __sxpaintTest.run('3d.space'), __sxpaintTest.three.getState().set({ mode: 'select', editPick: 'faces' }), 1)`)
  }
})

// ── Run ───────────────────────────────────────────────────────────────────

if (!args.includes('--no-build')) buildApp()
else if (!args.includes('--part')) buildMcp()
/**
 * The page at the size the window is meant to have. On a small or scaled screen
 * (a laptop, or the main one switched off) the window comes out smaller, and
 * buttons and nodes the checks click on lie under something else.
 */
async function steady(app) {
  await (await app.page()).send('Emulation.setDeviceMetricsOverride', PAGE)
  return app
}
let app = await steady(await launchApp({ input: true }))
let failed = 0
const chosen = (c, i) => i % parts === part - 1 && (!only || only.split('|').some((o) => c.name.includes(o)))
const run = async (c, fn) => {
  const t0 = Date.now()
  try {
    const note = await fn()
    console.log(`✔ ${c.name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${note ? ` — ${note}` : ''}`)
  } catch (err) {
    failed++
    console.log(`✖ ${c.name}\n    ${String(err.message ?? err).split('\n').join('\n    ')}`)
  }
}
try {
  for (const [i, c] of checks.entries()) if (chosen(c, i)) await run(c, () => c.fn(app))
  for (const [i, c] of restarts.entries()) {
    if (!chosen(c, i)) continue
    await run(c, async () => {
      await c.before(app)
      await app.close()
      app = await steady(await launchApp({ input: true, keepHome: true }))
      return c.fn(app)
    })
  }
} finally {
  await app.close()
}
if (!existsSync(join(root, 'tests', 'golden'))) console.log('No golden images yet; run with --update to write them.')
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.')
process.exit(failed ? 1 : 0)

