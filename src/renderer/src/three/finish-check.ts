// Is it finished? What a person looking at a product picture notices is
// missing, measured on the object itself and on small pictures of it
// (check_finish). It judges craft, not taste: every line says what to do.

import { Box3, Vector3 } from 'three'
import { accentOf, colourOf, readPicture, standing, type PartFacts } from './finish-rules'
import type { SceneLayer } from './scene-layer'
import { FLOOR_NAME, frameView, sceneOf, subjects, VIEWS } from './studio'
import type { GroupData, ObjectData } from './types'

export interface FinishLine { check: string; ok: boolean; found: string; fix?: string }
export interface FinishReport { ready: boolean; passed: number; of: number; triangles: number; parts: number; checks: FinishLine[] }

export interface FinishSpec { layer?: string; triangles?: number }

const TRIANGLES = 600_000

const metalOf = (o: ObjectData): boolean => (o.material?.metalness ?? (/metal|gold|chrome|steel|silver|bronze|copper/.test(o.finish) ? 1 : 0)) > 0.6

function factsOf(scene: SceneLayer): { parts: PartFacts[]; triangles: number; points: Float32Array; box: Box3 } {
  const parts: PartFacts[] = [], box = new Box3(), some: number[] = [], a = new Vector3(), b = new Vector3(), c = new Vector3()
  let triangles = 0
  const list = scene.exportParts(undefined, 60_000).filter((p) => p.object.name !== FLOOR_NAME)
  for (const { object: o, geometry: g, world, of = 1 } of list) {
    const pos = g.getAttribute('position'), index = g.index, n = (index ? index.count : pos.count) / 3
    triangles += n * of
    // A sample of the faces is enough to weigh one part against another.
    const step = Math.max(1, Math.floor(n / 4000)), own = new Box3()
    let area = 0
    for (let t = 0; t < n; t += step) {
      const at = (k: number): number => (index ? index.getX(t * 3 + k) : t * 3 + k)
      a.fromBufferAttribute(pos, at(0)).applyMatrix4(world)
      b.fromBufferAttribute(pos, at(1)).applyMatrix4(world)
      c.fromBufferAttribute(pos, at(2)).applyMatrix4(world)
      own.expandByPoint(a).expandByPoint(b).expandByPoint(c)
      area += b.sub(a).cross(c.sub(a)).length() / 2
    }
    g.computeBoundingBox()
    box.union(g.boundingBox!.clone().applyMatrix4(world))
    const every = Math.max(1, Math.floor(pos.count / 20000))
    for (let i = 0; i < pos.count; i += every) { a.fromBufferAttribute(pos, i).applyMatrix4(world); some.push(a.x, a.y, a.z) }
    const s = own.getSize(new Vector3()), m = o.material
    parts.push({
      name: o.name, color: o.color, metal: metalOf(o), area: area * step * of, size: Math.max(s.x, s.y, s.z), soft: (m?.edge ?? 0) > 0,
      look: [Math.round(colourOf(o.color).hue / 24), Math.round(colourOf(o.color).light * 6), Math.round((m?.roughness ?? 0.4) * 5), metalOf(o), m?.craft?.kind ?? ''].join('|')
    })
  }
  return { parts, triangles: Math.round(triangles), points: new Float32Array(some), box }
}

const pc = (v: number): string => `${Math.round(v * 100)}%`

export async function checkFinish(spec: FinishSpec): Promise<FinishReport> {
  const scene = sceneOf(spec.layer), list = subjects(scene)
  if (!list.length) throw new Error('There is nothing on this 3D layer to check.')
  await scene.shapesReady()
  const { parts, triangles, points, box } = factsOf(scene), limit = spec.triangles ?? TRIANGLES
  const whole = Math.max(...box.getSize(new Vector3()).toArray()), checks: FinishLine[] = []
  const say = (check: string, ok: boolean, found: string, fix: string): void => { checks.push(ok ? { check, ok, found } : { check, ok, found, fix }) }

  // The script says what it made, even where copies were joined into one object.
  const code = (scene.groups as GroupData[]).map((g) => g.build?.code ?? '').join('\n').replace(/\/\/.*$/gm, '')
  const words = /\btext\s*\(/.test(code) || list.some((o) => (o.shape as string) === 'text' || /text|label|logo|marking|engrav|print|decal|numeral/i.test(o.name))
  const hardware = /\b(bolt|nut|washer|rivet|thread|spring)\s*\(/.test(code)
  const small = parts.filter((p) => p.size < whole * 0.12).length

  // Seen from the front quarter, the front and behind: small quick pictures, enough to judge by.
  const all = scene.nodesBox(list.map((o) => o.id)), canvas = { w: scene.width, h: scene.height }, floor = scene.objects.find((o) => o.name === FLOOR_NAME && o.visible !== false)
  const look = async (view: string): Promise<ReturnType<typeof readPicture>> => {
    const pic = await scene.renderView(frameView(all, VIEWS[view], canvas), { quality: 'standard' }, 320), ctx = pic.getContext('2d')!
    return readPicture(ctx.getImageData(0, 0, pic.width, pic.height).data, pic.width, pic.height)
  }
  const shots: Record<string, ReturnType<typeof readPicture>> = {}
  if (floor) floor.visible = false
  try {
    if (floor) scene.render()
    for (const v of ['hero', 'front', 'back']) shots[v] = await look(v)
  } finally {
    if (floor) { floor.visible = true; scene.render() }
  }
  const { hero, front, back } = shots

  say('first view', hero.high - hero.low > 0.32 && hero.high > 0.42 && hero.clipped < 0.12,
    `light runs from ${pc(hero.low)} to ${pc(hero.high)}, ${pc(hero.clipped)} burnt out`,
    hero.high <= 0.42 ? 'Too dark to read: call set_studio, or raise its exposure.' : hero.clipped >= 0.12 ? 'Too bright: lower the exposure, or use set_studio { kind: "dark" }.' : 'Flat: call set_studio { kind: "dark" } or "dramatic", so edges catch light against dark.')
  const looks = new Set(parts.map((p) => p.look)).size, metals = new Set(parts.filter((p) => p.metal).map((p) => p.look)).size
  say('materials', looks >= 3, `${looks} different looks, ${metals} of them metal`, 'Split it into parts of different materials: a second metal, rubber, a lacquer. set_material { list: true } names them all.')
  const accent = accentOf(parts)
  say('accent colour', accent.share > 0.002 && accent.share < 0.4, accent.names.length ? `${pc(accent.share)} of the surface: ${accent.names.slice(0, 4).join(', ')}` : 'none',
    accent.share >= 0.4 ? 'So much strong colour that nothing stands out: keep it to a few small parts.' : 'Give one or two small parts a strong colour (an anodised ring, a stitched line, a cap).')
  say('markings', words, words ? 'lettering found' : 'no lettering', 'Engrave or print sizes, a made-up maker, a serial number: text(...) in the script, cut in or added.')
  say('small hardware', hardware || small >= 6, hardware ? 'fasteners in the script' : `${small} small parts`, 'Add what holds it together: bolts, washers, rivets, valves, clips.')
  const bare = front.detail > 0 ? back.detail / front.detail : 1
  say('back', bare > 0.3, `${pc(bare)} as much to see as the front`, 'The back is nearly blank: ribs, bolts, a hub, labels, whatever is really there.')
  const stands = standing(points, box)
  say('stands', stands, stands ? 'its weight is over what it stands on' : 'nothing holds it up', 'Give it something to stand on: a stand, feet, a cradle, a hook.')
  say('studio', !!scene.lighting.hdri && !!floor, scene.lighting.hdri ? (floor ? 'lit, with a floor' : 'lit, no floor') : 'the default light', 'Call set_studio: soft boxes, a floor and a wall fitted to it.')
  const soft = parts.filter((p) => p.soft).length / parts.length
  say('edges', soft > 0.6, `${pc(soft)} of the parts have soft edges`, 'Knife-sharp edges look like a computer made them: bevel them in the script, or set_material { material: { edge } }.')
  say('triangles', triangles <= limit, `${triangles.toLocaleString('en')} of ${limit.toLocaleString('en')}`, 'Fewer segments on small round parts, or decimate the heaviest.')
  const passed = checks.filter((c) => c.ok).length
  return { ready: passed === checks.length, passed, of: checks.length, triangles, parts: parts.length, checks }
}
