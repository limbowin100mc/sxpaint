// Whether the computer stays usable WHILE sxpaint works. Three things are measured,
// with sxpaint idle and then during a path-traced render, a high-quality render, an
// ambient occlusion bake and node material edits:
//
//   card wait   how long another program's tiny job waits for the graphics card
//   window      how long sxpaint's own page stands still, and how long a mouse move
//               sent to it waits for its answer
//   desktop     frames a second of the Windows desktop, and its longest gap
//
//   node tests/perf/desktop.mjs --out r.json                  build, then balanced, three times over
//   node tests/perf/desktop.mjs --out r.json --no-build       reuse the last build
//     --mode gentle|balanced|full    the power mode (a build without power modes is noted as "before")
//     --first                        only the first path-traced render, which readies the tracer's shaders:
//                                    after an install or update (empty app cache), and again in a second
//                                    launch that finds that cache, as on every other day. Run it a few times.
//     --repeat 3                     times over
//   node tests/perf/desktop.mjs --report r.json               the middle value and spread of all runs in
//                                    the file, against the goals. Exits with 1 when Balanced misses one.
//
// Every run adds to the file, and takes about a minute. Leave the computer alone meanwhile:
// the processor's load is noted, so a run beside other work can be told apart. The graphics driver has a shader
// cache of its own, shared by every program on the computer, so it is never cleared here:
// it is cold only the first time a build is ever measured. Leave that run out when
// comparing two builds. What a cold driver cache costs is not measured.
//
// To compare two builds, take turns (old, new, old, new) into one file, so that whatever
// changes on the computer meanwhile hits both. SXPAINT_TEST_OUT says which build runs.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { buildApp, launchApp, root } from '../e2e/harness.mjs'

const args = process.argv.slice(2)
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
/**
 * For Balanced: ms another program waits for the card in a path-traced render, ms sxpaint's page
 * may stand still and a mouse move may wait, the desktop's share of its idle frames and its longest
 * gap, seconds for the first path-traced render of a later launch, and how much longer than the
 * "before" build a finished render may take.
 */
const GOAL = { cardWait: 20, window: 100, mouse: 150, share: 90, gap: 100, laterLaunch: 5, slower: 1.35 }
const PATH = 'path-traced render, 1024 px'
const FIRST = 'first path-traced render after an install or update'
const AGAIN = 'first path-traced render of a later launch'
const WHOLE = 'path-traced render, 64 samples, to its end'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** The watcher: begin() starts a stretch, end() gives its numbers. */
async function startWatch() {
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'tests', 'perf', 'desktop-watch.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] })
  const waiting = []
  createInterface({ input: child.stdout }).on('line', (l) => waiting.shift()?.resolve(l))
  child.once('exit', () => waiting.splice(0).forEach((w) => w.reject(new Error('the desktop watcher stopped'))))
  const line = () => new Promise((resolve, reject) => waiting.push({ resolve, reject }))
  if ((await line()) !== 'ready') throw new Error('the desktop watcher did not start')
  return {
    begin: () => child.stdin.write('begin\n'),
    end: async () => {
      const answer = line()
      child.stdin.write('end\n')
      return JSON.parse(await answer)
    },
    close: () => {
      child.stdin.write('quit\n')
      setTimeout(() => child.kill(), 1000).unref()
    }
  }
}

/** The card's load and memory from nvidia-smi, four times a second; nothing without an NVIDIA card. */
function startCard() {
  let seen = []
  const child = spawn('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used', '--format=csv,noheader,nounits', '-lms', '250'], { stdio: ['ignore', 'pipe', 'ignore'] })
  child.on('error', () => undefined)
  createInterface({ input: child.stdout }).on('line', (l) => {
    const [load, mb] = l.split(',').map(Number)
    if (Number.isFinite(load)) seen.push({ load, mb })
  })
  return {
    begin: () => (seen = []),
    end: () => (seen.length ? { load: Math.round(seen.reduce((a, b) => a + b.load, 0) / seen.length), memoryMB: Math.max(...seen.map((x) => x.mb)) } : {}),
    close: () => child.kill()
  }
}

/** How busy all processor threads were since `from` (a cpus() reading), %. Other programs count too. */
function processorLoad(from) {
  let busy = 0, all = 0
  cpus().forEach(({ times }, i) => {
    const total = Object.keys(times).reduce((n, k) => n + times[k] - from[i].times[k], 0)
    all += total
    busy += total - (times.idle - from[i].times.idle)
  })
  return Math.round((busy / Math.max(1, all)) * 100)
}

/** A scene that costs something: glass, metal and soft plastic on a floor, at 1024 px. */
async function scene(app) {
  await app.call('new_canvas', { width: 1024, height: 1024, background: '#ffffff' })
  const ids = []
  const add = async (p) => ids.push((await app.call('add_3d_object', p)).id)
  await add({ shape: 'cube', x: 512, y: 820, width: 900, height: 40, depth: 700, color: '#d9d4cb', finish: 'matte' })
  await add({ shape: 'cube', x: 300, y: 660, size: 260, color: '#ff5a36', finish: 'soft-plastic', round: 30 })
  await add({ shape: 'sphere', x: 560, y: 640, size: 300, color: '#ffffff', finish: 'glass' })
  await add({ shape: 'torus', x: 770, y: 640, size: 260, color: '#c9ced6', finish: 'satin-metal' })
  await app.call('set_3d_lighting', { preset: 'Softbox' })
  return ids
}

/** Starts a job, lets it run for `ms`, starts it again if it ends early, then stops it. */
async function keepBusy(app, ms, method, params) {
  const end = Date.now() + ms
  let runs = 0
  while (Date.now() < end) {
    const res = await app.call(method, { ...params, wait_seconds: 0 })
    runs++
    if (!res.job) continue
    let state = res
    while (state.status === 'running' && Date.now() < end) {
      await sleep(100)
      state = await app.call('get_job', { id: res.job })
    }
    if (state.status === 'failed') throw new Error(`${method}: ${state.error}`)
    if (state.status === 'running') {
      await app.call('cancel_job', { id: res.job })
      for (let i = 0; i < 100 && (await app.call('get_job', { id: res.job })).status === 'running'; i++) await sleep(50)
    }
  }
  return runs
}

/** Repeats a call that isn't a job for `ms`. */
async function callUntil(ms, call) {
  const end = Date.now() + ms
  let runs = 0
  for (; Date.now() < end; runs++) await call(runs)
  return runs
}

const graph = (i) => ({
  nodes: {
    nodes: [
      { id: 'n', type: 'noise', params: { scale: 4 + i, detail: 6, seed: i } },
      { id: 'c', type: 'ramp', params: { stops: [{ at: 0, color: '#3a2b20' }, { at: 1, color: '#d8a26a' }] } },
      { id: 'out', type: 'output', params: { strength: 0.5 } }
    ],
    links: [{ from: 'n', to: 'c', input: 'fac' }, { from: 'c', to: 'out', input: 'color' }, { from: 'n', to: 'out', input: 'bump' }]
  }
})

/** Everything that is measured: each stretch runs its work for a few seconds. */
const WORK = [
  { name: FIRST, run: async (app) => { await app.call('render_3d', { engine: 'path', samples: 8, layers: false }); return 1 } },
  { name: PATH, run: (app) => keepBusy(app, 4000, 'render_3d', { engine: 'path', samples: 4096, layers: false }) },
  // Run to its end, to see what staying out of the way costs.
  { name: WHOLE, run: async (app) => { await app.call('render_3d', { engine: 'path', samples: 64, layers: false }); return 1 } },
  { name: 'high-quality render, 1024 px', run: (app) => keepBusy(app, 2000, 'render_3d', { engine: 'high', layers: false }) },
  { name: 'ambient occlusion bake', run: (app, ids) => callUntil(1, () => app.call('bake_3d', { id: ids[3], occlusion: true, neighbours: true, flatten: false, rays: 256 })) },
  { name: 'material edits', run: (app, ids) => callUntil(2500, (i) => app.call('set_material', { ids: [ids[1]], material: graph(i) })) }
]

const middle = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]

/** The middle value and spread of every stretch in a file, and what Balanced misses. */
function report(file) {
  const rows = JSON.parse(readFileSync(file, 'utf8'))
  const rates = [...new Set(rows.filter((r) => r.mode === 'idle').map((r) => Math.round(r.fps / 5) * 5))]
  console.log(`the desktop, idle: ${rates.join(' and ')} frames a second${rates.length > 1 ? '. The screen changed between runs: compare with care' : ''}`)
  const missed = []
  for (const mode of ['idle', 'before', 'gentle', 'balanced', 'full']) {
    for (const name of [...new Set(rows.filter((r) => r.mode === mode).map((r) => r.name))]) {
      const own = rows.filter((r) => r.mode === mode && r.name === name)
      const v = (key, digits = 0) => {
        const all = own.filter((r) => key !== 'input' || r.shown !== false).map((r) => r[key]).filter((x) => x !== undefined)
        return all.length ? `${middle(all).toFixed(digits)} (${Math.min(...all).toFixed(digits)} to ${Math.max(...all).toFixed(digits)})` : 'no data'
      }
      console.log(`${mode}: ${name}, ${own.length} times
    card wait 99th ${v('cardP99')} ms, longest ${v('cardLongest')} ms
    window still ${v('window')} ms, a mouse move answered within ${v('input')} ms
    desktop ${v('share')}% of its frames, longest gap ${v('longest')} ms; timer late 99th ${v('timerP99', 1)} ms
    card ${v('load')}% busy, processor ${v('processor')}%, ${v('memoryMB')} MB in use by all programs; ${v('each', 1)} s a run`)
      if (mode !== 'balanced') continue
      // The worst of the runs counts: one freeze is one too many.
      const worst = (key) => Math.max(...own.map((r) => (key === 'input' && r.shown === false ? 0 : r[key])))
      if (own.every((r) => r.shown === false)) missed.push(`${name}: the window was covered every time, so mouse moves were not measured`)
      if (name === PATH && worst('cardP99') >= GOAL.cardWait) missed.push(`${name}: card wait ${worst('cardP99')} ms, the goal is under ${GOAL.cardWait}`)
      if (worst('window') > GOAL.window) missed.push(`${name}: sxpaint's window stood still ${worst('window')} ms, the goal is ${GOAL.window}`)
      if (worst('input') > GOAL.mouse) missed.push(`${name}: a mouse move waited ${worst('input')} ms, the goal is ${GOAL.mouse}`)
      if (name === AGAIN && worst('each') > GOAL.laterLaunch) missed.push(`${name}: ${worst('each').toFixed(1)} s, the goal is ${GOAL.laterLaunch}`)
      const old = rows.filter((r) => r.mode === 'before' && r.name === WHOLE).map((r) => r.each)
      if (name === WHOLE && old.length) {
        // Middle against middle: this is about speed, not about the one bad moment.
        const ratio = middle(own.map((r) => r.each)) / middle(old)
        console.log(`    ${ratio.toFixed(2)} times as long as before`)
        if (ratio > GOAL.slower) missed.push(`${name}: ${ratio.toFixed(2)} times as long as before, the goal is ${GOAL.slower}`)
      }
      if (Math.min(...own.map((r) => r.share)) < GOAL.share || worst('longest') > GOAL.gap) missed.push(`${name}: the desktop stuttered`)
    }
  }
  const has = (name) => rows.some((r) => r.mode === 'balanced' && r.name === name)
  if (!rows.some((r) => r.mode === 'before' && r.name === WHOLE)) missed.push('there is no "before" build in the file to compare the finished render with')
  if (!has(PATH) || !has(WHOLE) || !has(FIRST) || !has(AGAIN)) missed.push('Balanced was not measured in full (run it with and without --first)')
  console.log(missed.length ? `\nBalanced misses:\n  ${missed.join('\n  ')}` : '\nBalanced meets every goal.')
  return missed.length ? 1 : 0
}

if (opt('--report')) process.exit(report(opt('--report')))

if (!args.includes('--no-build')) buildApp()
const rows = []
const watch = await startWatch()
const card = startCard()
/** One launch of the app, with everything asked for measured in it. `again`: with the home folder of the launch before. */
async function session(again) {
  const app = await launchApp({ input: true, keepHome: again })
  try {
    const page = await app.page()
    await page.evaluate(`(() => { let last = performance.now(); window.__still = 0; setInterval(() => { const t = performance.now(); window.__still = Math.max(window.__still, t - last); last = t }, 4); window.__frames = 0; const draw = () => { window.__frames++; requestAnimationFrame(draw) }; draw() })()`)

    /** Moves the mouse over the picture again and again; the page answers each move when it has dealt with it. */
    let moving = true
    let slowest = 0
    const mouse = (async () => {
      for (let i = 0; moving; i++) {
        const t = performance.now()
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 500 + (i % 60), y: 400 })
        slowest = Math.max(slowest, performance.now() - t)
        await sleep(30)
      }
    })()

    /** Waits until the app has been quiet for a second. */
    const settle = async () => {
      // Behind another window Chromium draws the page about once a second, and a mouse move waits for that.
      await page.send('Page.bringToFront')
      for (let i = 0; i < 15; i++) {
        await page.evaluate('window.__still = 0')
        await sleep(1000)
        if ((await page.evaluate('window.__still')) < 60) break
      }
      await page.evaluate('window.__frames = 0')
      await sleep(500)
      const { frames, seen } = await page.evaluate('({ frames: window.__frames, seen: document.visibilityState })')
      return seen === 'visible' && frames > 10
    }
    let idle = 0
    const measure = async (mode, name, run) => {
      const shown = await settle()
      await page.evaluate('window.__still = 0')
      slowest = 0
      card.begin()
      watch.begin()
      const cpu = cpus()
      const t = performance.now()
      let runs, r
      try {
        runs = await run()
        // A move still waiting for its answer counts too.
        await page.evaluate('1')
        await sleep(40)
      } finally {
        r = { ...(await watch.end()), ...card.end(), processor: processorLoad(cpu) }
      }
      if (!idle) idle = r.fps
      const row = { mode, name, ...r, share: Math.round((r.fps / idle) * 100), window: await page.evaluate('Math.round(window.__still)'), input: Math.round(slowest), shown, runs, each: (performance.now() - t) / 1000 / Math.max(1, runs) }
      rows.push(row)
      console.log(`${mode.padEnd(9)} ${name.slice(0, 50).padEnd(28)} card wait ${r.cardP99.toFixed(0).padStart(3)} ms (longest ${r.cardLongest.toFixed(0)})  window still ${String(row.window).padStart(5)} ms, mouse ${String(row.input).padStart(5)} ms  desktop ${r.fps.toFixed(0)} fps, gap ${r.longest.toFixed(0)} ms  ${runs} runs in ${r.seconds} s, processor ${r.processor}%${shown ? '' : '  (WINDOW COVERED: its mouse time does not count)'}`)
    }

    const ids = await scene(app)
    const canSet = (await app.waitWelcome()).methods.includes('power_3d')
    const mode = canSet ? (opt('--mode') ?? 'balanced') : 'before'
    if (canSet) await app.call('power_3d', { mode })
    await measure('idle', 'sxpaint idle', async () => {
      await sleep(2000)
      return 1
    })
    const first = WORK.find((w) => w.name === FIRST)
    if (args.includes('--first')) await measure(mode, again ? AGAIN : FIRST, () => first.run(app))
    else {
      await first.run(app)
      for (let i = 0; i < Number(opt('--repeat') ?? 3); i++) {
        for (const w of WORK) if (w !== first) await measure(mode, w.name, () => w.run(app, ids))
      }
    }
    moving = false
    await mouse
  } finally {
    await app.close()
  }
}

try {
  for (const again of args.includes('--first') ? [false, true] : [false]) await session(again)
} finally {
  watch.close()
  card.close()
}
const file = opt('--out')
if (file) writeFileSync(file, JSON.stringify([...(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []), ...rows], null, 1))
process.exit(0)
