// End-to-end tests: builds sxpaint into .test/build, starts a private copy, and
// drives it over the AI bridge. Pictures are compared with tests/golden/*.png.
//
//   npm run test:e2e                     build, then run every check
//   npm run test:e2e -- --no-build       reuse the last build
//   npm run test:e2e -- --update         rewrite the golden images
//   npm run test:e2e -- --only jobs      only checks whose name contains "jobs"
//
// A window of the test copy opens while the checks run; it closes at the end.

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildApp, buildMcp, homeDir, launchApp, root, startMcp } from './harness.mjs'
import { difference, isSame, matchGolden, pixels } from './golden.mjs'

const args = process.argv.slice(2)
const update = args.includes('--update')
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : ''

const checks = []
const check = (name, fn) => checks.push({ name, fn })

const work = (...p) => join(homeDir, 'work', ...p)
const image = async (app, extra = {}) => (await app.call('get_canvas_image', { max_size: 512, background: 'white', ...extra })).data
const golden = async (name, png) => {
  const r = await matchGolden(name, png, { update })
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
  assert.equal(layer.scene.version, 4, 'new files should be scene version 4')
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
  assert.equal(JSON.parse(readFileSync(resaved, 'utf8')).layers.find((l) => l.scene).scene.version, 4)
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
  assert.equal(scene.version, 4)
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
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).layers.find((l) => l.scene).scene.version, 4)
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

check('MCP server reports versions and lists the new tools', async () => {
  const mcp = startMcp()
  try {
    await mcp.init()
    const { tools } = await mcp.listTools()
    const names = tools.map((t) => t.name)
    for (const t of ['get_version', 'get_job', 'cancel_job', 'set_3d_render', 'group_3d_objects', 'ungroup_3d', 'add_3d_light', 'update_3d_light', 'set_3d_view', 'add_modifier', 'update_modifier', 'remove_modifier', 'add_curve']) assert.ok(names.includes(t), `tools/list lacks ${t}`)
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

// ── Run ───────────────────────────────────────────────────────────────────

if (!args.includes('--no-build')) buildApp()
else buildMcp()
const app = await launchApp()
let failed = 0
try {
  for (const c of checks) {
    if (only && !c.name.includes(only)) continue
    const t0 = Date.now()
    try {
      const note = await c.fn(app)
      console.log(`✔ ${c.name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${note ? ` — ${note}` : ''}`)
    } catch (err) {
      failed++
      console.log(`✖ ${c.name}\n    ${String(err.message ?? err).split('\n').join('\n    ')}`)
    }
  }
} finally {
  await app.close()
}
if (!existsSync(join(root, 'tests', 'golden'))) console.log('No golden images yet; run with --update to write them.')
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.')
process.exit(failed ? 1 : 0)
