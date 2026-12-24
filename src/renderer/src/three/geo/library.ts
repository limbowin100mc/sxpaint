// Ready-made graphs. Those marked "on" change or cover the object they are put
// on; the others make something of their own. Things that run along a line use
// the object's own curve when it is one, and a line of their own when not.

import { cleanGeoGraph, type GeoGraph } from './graph'
import './nodes'

type Nodes = Record<string, [string, Record<string, unknown>?, string?]>
interface Ready { id: string; label: string; note: string; on?: boolean; make: () => unknown }

const num = (name: string, def: number, min: number, max: number, step?: number, note?: string): unknown => ({ name, kind: 'float', default: def, min, max, ...(step ? { step } : {}), ...(note ? { note } : {}) })
const int = (name: string, def: number, min: number, max: number, note?: string): unknown => ({ name, kind: 'int', default: def, min, max, step: 1, ...(note ? { note } : {}) })
const color = (name: string, def: string): unknown => ({ name, kind: 'color', default: def })
const seed = int('Seed', 1, 0, 999, 'Another number, another version.')
const own = { name: 'Geometry', kind: 'geometry' }

const level = (nodes: Nodes, links: string): { nodes: unknown[]; links: string[] } => ({
  nodes: [{ id: 'in', type: 'group_input' }, ...Object.entries(nodes).map(([id, [type, values, label]]) => ({ id, type, ...(values ? { values } : {}), ...(label ? { label } : {}) })), { id: 'out', type: 'group_output' }],
  links: links.split('\n').flatMap((l) => l.split(';')).map((l) => l.trim()).filter(Boolean)
})
const group = (id: string, name: string, inputs: unknown[], outputs: unknown[], nodes: Nodes, links: string): unknown => ({ id, name, inputs, outputs, ...level(nodes, links) })

/** The object's own line, or a gentle bend `Length` long. */
const LINE = group('line', 'Line to follow', [num('Length', 700, 10, 4000), num('Bend', 80, -1000, 1000)], [{ name: 'Curve', kind: 'geometry' }], {
  me: ['self'], count: ['domain_size'], half: ['math', { op: 'multiply', b: 0.5 }], left: ['math', { op: 'multiply', b: -0.5 }], third: ['math', { op: 'multiply', b: 0.2 }], less: ['math', { op: 'multiply', b: -0.2 }],
  a: ['combine_xyz'], b: ['combine_xyz'], c: ['combine_xyz'], d: ['combine_xyz'], bend: ['curve_bezier', { points: 48 }], pick: ['switch', { data: 'geometry' }]
}, `me.curves > count; count.curves > pick.switch; me.curves > pick.yes
  in.Length > half.a; in.Length > left.a; in.Length > third.a; in.Length > less.a
  left > a.x; less > b.x; third > c.x; half > d.x; in.Bend > b.z; in.Bend > c.z
  a > bend.start; b > bend.pull_start; c > bend.pull_end; d > bend.end; bend > pick.no; pick > out.Curve`)

const along = { line: ['group', { group: 'line' }] } as unknown as Nodes
const LENGTH = [num('Length', 700, 50, 4000, 10, 'Used when the object is not a curve.'), num('Bend', 80, -1000, 1000, 5)]
const FROM_LINE = 'in.Length > line.Length; in.Bend > line.Bend'

export const LIBRARY: Ready[] = [
  {
    id: 'scatter-object', label: 'Scatter an object', on: true, note: 'Copies of any object or group spread over this one, standing on its surface.',
    make: () => ({
      inputs: [own, { name: 'Object', kind: 'object' }, int('Count', 400, 0, 100000), num('Apart', 0, 0, 500, 1, 'Fills the surface with none closer than this, whatever the count; 0 goes by the count.'), num('Smallest', 0.6, 0.01, 5, 0.05), num('Largest', 1.3, 0.01, 5, 0.05), num('Slope', 180, 0, 180, 1, 'Only where the surface leans less than this from level.'), seed],
      ...level({
        up: ['facing'], even: ['compare', { op: 'greater', b: 0 }], loose: ['scatter', { mode: 'count' }], apart: ['scatter', { mode: 'even' }], points: ['switch'], turn: ['switch', { data: 'rotation' }],
        thing: ['group_objects'], size: ['random_value'], spin: ['random_value', { data: 'vector', min: [0, 0, 0], max: [0, 360, 0] }], turned: ['rotate_rotation'], copies: ['instance_on_points', { pick: true }], pick: ['random_value', { data: 'int', min: 0, max: 1000 }], all: ['join']
      }, `in.Slope > up.angle; in.Apart > even.a; even > points.switch; even > turn.switch
        in.Geometry > loose.geometry; up > loose.selection; in.Count > loose.count; in.Seed > loose.seed; loose.geometry > points.no; loose.rotation > turn.no
        in.Geometry > apart.geometry; up > apart.selection; in.Apart > apart.distance; in.Seed > apart.seed; apart.geometry > points.yes; apart.rotation > turn.yes
        in.Object > thing.object; in.Smallest > size.min; in.Largest > size.max; in.Seed > size.seed; in.Seed > spin.seed; in.Seed > pick.seed
        turn > turned.rotation; spin > turned.by; points > copies.points; thing > copies.instance; pick > copies.index; turned > copies.rotation; size > copies.scale
        in.Geometry > all.geometry; copies > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'grass', label: 'Grass', on: true, note: 'Blades of grass on every part of the object that looks up, leaning and waving.',
    make: () => ({
      inputs: [own, int('Blades', 6000, 0, 300000), num('Height', 60, 2, 600), num('Width', 5, 0.2, 60, 0.1), num('Lean', 22, 0, 80), num('Wind', 0, 0, 60, 1, 'Moves on the timeline.'), color('Root', '#2f4a1c'), color('Tip', '#8fae4c'), seed],
      ...level({
        stem: ['curve_bezier', { start: [0, 0, 0], pull_start: [0, 0.45, 0], pull_end: [0, 0.8, 0.12], end: [0, 1, 0.42], points: 6 }, 'One blade'],
        t: ['curve_parameter'], thin: ['float_curve', { curve: [[0, 0.75], [0.35, 1], [1, 0.04]] }], thick: ['set_curve_radius'], profile: ['curve_line', { start: [-0.5, 0, 0], end: [0.5, 0, 0] }],
        shade: ['mix', { data: 'color' }], tint: ['store', { name: 'color', data: 'color', domain: 'point' }], blade: ['curve_to_mesh', { caps: false }], look: ['set_material', { color: '#ffffff', finish: 'soft-plastic', roughness: 0.55 }], smooth: ['smooth_shade', { angle: 180 }],
        up: ['facing', { angle: 60 }], spots: ['scatter', { mode: 'count' }], spin: ['random_value', { data: 'vector', min: [0, 0, 0], max: [0, 360, 0] }], leans: ['random_value', { data: 'vector', min: [0, 0, 0] }], leanTo: ['combine_xyz'],
        clumps: ['noise', { scale: 140, detail: 2 }], grown: ['map_range', { from_min: 0.25, from_max: 0.75, to_min: 0.45, to_max: 1.15 }], vary: ['random_value', { min: 0.75, max: 1.2 }], tall: ['math', { op: 'multiply' }], high: ['math', { op: 'multiply' }],
        wide: ['combine_xyz'], time: ['scene_time'], phase: ['math', { op: 'multiply', b: 0.6 }], gust: ['noise', { scale: 260, detail: 1 }], push: ['map_range', { to_min: 0, to_max: 1 }], sway: ['math', { op: 'multiply' }], blown: ['combine_xyz'],
        a: ['rotate_rotation'], b: ['rotate_rotation'], c: ['rotate_rotation', { space: 'world' }], copies: ['instance_on_points'], all: ['join']
      }, `stem > thick.geometry; t.factor > thin.value; thin > thick.radius; in.Root > shade.a; in.Tip > shade.b; t.factor > shade.factor
        thick > tint.geometry; shade > tint.value; tint > blade.geometry; profile > blade.profile; blade > smooth.geometry; smooth > look.geometry
        in.Geometry > spots.geometry; up > spots.selection; in.Blades > spots.count; in.Seed > spots.seed; in.Seed > spin.seed; in.Seed > leans.seed; in.Lean > leanTo.x; in.Lean > leanTo.z; leanTo > leans.max
        clumps.value > grown.value; in.Seed > clumps.seed; in.Seed > vary.seed; grown > tall.a; vary > tall.b; tall > high.a; in.Height > high.b; in.Width > wide.x; high > wide.y; high > wide.z
        time.seconds > phase.a; phase > gust.phase; gust.value > push.value; push > sway.a; in.Wind > sway.b; sway > blown.z
        spots.rotation > a.rotation; spin > a.by; a > b.rotation; leans > b.by; b > c.rotation; blown > c.by
        spots.geometry > copies.points; look > copies.instance; c > copies.rotation; wide > copies.scale
        in.Geometry > all.geometry; copies > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'rocks', label: 'Rocks', note: 'A scatter of different stones, big and small, on a round patch of ground.',
    make: () => ({
      inputs: [int('Count', 60, 1, 20000), num('Area', 360, 10, 5000), num('Size', 34, 1, 500), num('Rough', 0.35, 0, 1, 0.01), color('Stone', '#8b8378'), seed],
      groups: [group('stone', 'One stone', [int('Index', 0, 0, 99), num('Rough', 0.35, 0, 1), int('Seed', 1, 0, 999)], [{ name: 'Stone', kind: 'geometry' }], {
        ball: ['ico_sphere', { radius: 1, detail: 4 }], which: ['integer_math', { op: 'multiply', b: 31 }], s: ['integer_math', { op: 'add' }], cells: ['voronoi', { scale: 1.15 }], bumps: ['noise', { scale: 0.7, detail: 4 }],
        a: ['map_range', { from_max: 0.9, to_min: -1, to_max: 0.25 }], b: ['math', { op: 'multiply_add', b: 0.35, c: -0.17 }], sum: ['math', { op: 'add' }], much: ['math', { op: 'multiply' }], push: ['displace'], squash: ['random_value', { data: 'vector', min: [0.8, 0.5, 0.65], max: [1.25, 0.85, 1.1] }], sized: ['transform'], first: ['value_at', { data: 'vector' }], smooth: ['smooth_shade', { angle: 28 }]
      }, `in.Index > which.a; which > s.a; in.Seed > s.b; s > cells.seed; s > bumps.seed; cells.distance > a.value; bumps.value > b.a; a > sum.a; b > sum.b; sum > much.a; in.Rough > much.b
        ball > push.geometry; much > push.distance; push > sized.geometry; sized > smooth.geometry; smooth > out.Stone`)],
      ...level({
        ground: ['disc', { sides: 48, fill: 'fan' }], spots: ['scatter'], kinds: ['points', { count: 6 }], each: ['for_each', { over: 'point', group: 'stone' }], apart: ['split_to_instances'],
        pick: ['random_value', { data: 'int', min: 0, max: 1000 }], r: ['random_value'], small: ['float_curve', { curve: [[0, 0.22], [0.7, 0.5], [1, 1.5]] }], size: ['math', { op: 'multiply' }], squash: ['random_value', { data: 'vector', min: [0.8, 0.5, 0.7], max: [1.25, 0.85, 1.1] }], sized: ['vector_math', { op: 'scale' }],
        turn: ['random_value', { data: 'vector', min: [-14, 0, -14], max: [14, 360, 14] }], copies: ['instance_on_points', { pick: true }], tone: ['random_value', { data: 'color', from: '#b9b2a8', to: '#ffffff' }], tint: ['set_color', { domain: 'instance' }], look: ['set_material', { finish: 'matte', roughness: 0.9 }]
      }, `in.Area > ground.radius; ground > spots.geometry; in.Count > spots.count; in.Seed > spots.seed; kinds > each.geometry; in.Rough > each.Rough; in.Seed > each.Seed; in.Stone > look.color; each.Stone > look.geometry; look > apart.geometry
        in.Seed > pick.seed; in.Seed > r.seed; in.Seed > squash.seed; in.Seed > turn.seed; in.Seed > tone.seed; r > small.value; small > size.a; in.Size > size.b; squash > sized.a; size > sized.scale
        spots.geometry > copies.points; apart > copies.instance; pick > copies.index; turn > copies.rotation; sized > copies.scale; copies > tint.geometry; tone > tint.color; tint > out.Geometry`)
    })
  },
  {
    id: 'tree', label: 'Tree', note: 'A trunk that splits into branches again and again, with leaves on the last ones.',
    make: () => ({
      inputs: [num('Height', 520, 50, 3000), num('Thickness', 30, 2, 200), int('Splits', 4, 1, 6), int('Branches', 5, 1, 8, 'From each branch.'), num('Spread', 52, 5, 110), int('Leaves', 6, 0, 30, 'On each twig.'), num('Leaf', 22, 2, 200), color('Bark', '#5c4633'), color('Leaf colour', '#5f8a37'), seed],
      groups: [group('split', 'Split once', [{ name: 'All', kind: 'geometry' }, { name: 'Last', kind: 'geometry' }, int('Branches', 4, 1, 8), num('Spread', 46, 0, 120), int('Seed', 1, 0, 999), int('Iteration', 0, 0, 20)], [{ name: 'All', kind: 'geometry' }, { name: 'Last', kind: 'geometry' }], {
        part: ['trim', { start: 0.4, end: 1 }], spots: ['curve_to_points', { mode: 'count' }], s: ['integer_math', { op: 'multiply', b: 17 }], sd: ['integer_math', { op: 'add' }],
        num: ['index'], golden: ['math', { op: 'multiply', b: 137.5 }], wob: ['random_value', { min: -30, max: 30 }], round: ['math', { op: 'add' }], spin: ['combine_xyz'], lean: ['random_value', { min: 0.6, max: 1.15 }], much: ['math', { op: 'multiply' }], tip: ['combine_xyz'], way: ['align_to_vector'], a: ['rotate_rotation'], b: ['rotate_rotation'], up: ['align_to_vector', { factor: 0.16, vector: [0, 1, 0] }],
        len: ['curve_length'], many: ['domain_size'], one: ['math', { op: 'divide' }], r: ['random_value', { min: 0.45, max: 0.75 }], long: ['math', { op: 'multiply' }], thick: ['radius'], held: ['capture', { domain: 'point' }], thinner: ['math', { op: 'multiply', b: 0.62 }],
        twig: ['curve_bezier', { start: [0, 0, 0], pull_start: [0.03, 0.33, 0], pull_end: [-0.05, 0.66, 0.06], end: [0.02, 1, 0.1], points: 8 }], copies: ['instance_on_points'], real: ['realize'], t: ['curve_parameter'], taper: ['map_range', { to_min: 1, to_max: 0.55 }], from: ['named_value', { name: 'thick' }], rad: ['math', { op: 'multiply' }], sized: ['set_curve_radius'], keep: ['store', { name: 'thick', domain: 'instance' }], all: ['join']
      }, `in.Last > part.geometry; part > spots.geometry; in.Branches > spots.count; in.Iteration > s.a; s > sd.a; in.Seed > sd.b
        num > golden.a; golden > round.a; wob > round.b; round > spin.y; sd > wob.seed; sd > lean.seed; sd > r.seed; lean > much.a; in.Spread > much.b; much > tip.x
        spots.tangent > way.vector; way > a.rotation; spin > a.by; a > b.rotation; tip > b.by; b > up.rotation
        in.Last > len.geometry; in.Last > many.geometry; len > one.a; many.curves > one.b; r > long.a; one > long.b
        spots.geometry > held.geometry; thick > held.value; held.geometry > copies.points; twig > copies.instance; up > copies.rotation; long > copies.scale; held.value > thinner.a; copies > keep.geometry; thinner > keep.value; keep > real.geometry
        t.factor > taper.value; taper > rad.a; from.value > rad.b; real > sized.geometry; rad > sized.radius; in.All > all.geometry; sized > all.geometry; all > out.All; sized > out.Last`)],
      ...level({
        top: ['combine_xyz'], bend: ['math', { op: 'multiply', b: 0.05 }], third: ['math', { op: 'multiply', b: 0.35 }], way: ['combine_xyz'], half: ['math', { op: 'multiply', b: 0.5 }], h: ['math', { op: 'multiply', b: 0.6 }], trunk: ['curve_bezier', { start: [0, 0, 0], points: 16 }], way2: ['combine_xyz'], less: ['math', { op: 'multiply', b: -0.04 }],
        t: ['curve_parameter'], taper: ['float_curve', { curve: [[0, 1.45], [0.08, 1], [1, 0.5]] }], rad: ['math', { op: 'multiply' }], sized: ['set_curve_radius'], grow: ['repeat', { group: 'split' }], bark: ['curve_to_mesh', { radius: 1, sides: 10 }], barky: ['set_material', { finish: 'matte', roughness: 0.95 }],
        last: ['trim', { start: 0.25, end: 1 }], spots: ['curve_to_points', { mode: 'count' }], none: ['compare', { data: 'int', op: 'greater', b: 0 }], some: ['switch'],
        leafline: ['curve_bezier', { start: [0, 0, 0], pull_start: [0, 0.4, 0.08], pull_end: [0, 0.7, 0.02], end: [0, 1, -0.14], points: 7 }], lt: ['curve_parameter'], wide: ['float_curve', { curve: [[0, 0.06], [0.2, 0.7], [0.45, 1], [0.8, 0.55], [1, 0.03]] }], lw: ['set_curve_radius'], lp: ['curve_drawn', { points: '-0.26 0.05 0, 0 0 0, 0.26 0.05 0', smooth: false }], leaf: ['curve_to_mesh', { caps: false }], round: ['smooth_shade', { angle: 180 }], green: ['set_material', { finish: 'soft-plastic', roughness: 0.5 }],
        spin: ['random_value', { data: 'vector', min: [0, 0, 0], max: [0, 360, 0] }], droop: ['random_value', { data: 'vector', min: [35, 0, -25], max: [100, 0, 25] }], aim: ['align_to_vector'], spun: ['rotate_rotation'], turned: ['rotate_rotation'], vary: ['random_value', { min: 0.6, max: 1.2 }], ls: ['math', { op: 'multiply' }], copies: ['instance_on_points'], tone: ['random_value', { data: 'color', from: '#a9b47a', to: '#ffffff' }], tint: ['set_color', { domain: 'instance' }], all: ['join']
      }, `in.Height > h.a; h > top.y; h > bend.a; h > third.a; h > half.a; h > less.a; bend > way.x; third > way.y; less > way2.x; half > way2.y; way > trunk.pull_start; way2 > trunk.pull_end; top > trunk.end
        t.factor > taper.value; taper > rad.a; in.Thickness > rad.b; trunk > sized.geometry; rad > sized.radius; sized > grow.All; sized > grow.Last; in.Splits > grow.times; in.Branches > grow.Branches; in.Spread > grow.Spread; in.Seed > grow.Seed
        grow.All > bark.geometry; bark.geometry > barky.geometry; in.Bark > barky.color; barky > all.geometry
        grow.Last > last.geometry; last > spots.geometry; in.Leaves > spots.count; in.Leaves > none.a; none > some.switch; spots.geometry > some.yes
        leafline > lw.geometry; lt.factor > wide.value; wide > lw.radius; lw > leaf.geometry; lp > leaf.profile; leaf > round.geometry; round > green.geometry; in.Leaf colour > green.color
        spots.tangent > aim.vector; aim > spun.rotation; spin > spun.by; spun > turned.rotation; droop > turned.by; in.Seed > spin.seed; in.Seed > droop.seed; in.Seed > vary.seed; in.Seed > tone.seed; vary > ls.a; in.Leaf > ls.b
        some > copies.points; green > copies.instance; turned > copies.rotation; ls > copies.scale; copies > tint.geometry; tone > tint.color; tint > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'fence', label: 'Fence', note: 'Posts, rails and pointed pickets along a line. On a curve it follows it.',
    make: () => ({
      inputs: [...LENGTH, num('Height', 120, 10, 1000), num('Posts apart', 130, 20, 1000), num('Pickets apart', 20, 5, 200), num('Post size', 14, 2, 100), color('Colour', '#d8d2c4')],
      groups: [LINE],
      ...level({
        ...along, up: ['curve_up'],
        pt: ['curve_to_points', { mode: 'length' }], tall: ['math', { op: 'multiply', b: 1.12 }], ph: ['math', { op: 'multiply', b: 0.56 }], ps: ['combine_xyz'], post: ['cube'], pr: ['bevel', { width: 1.5, segments: 2 }], pm: ['combine_xyz'], stand: ['transform'], cw: ['math', { op: 'multiply', b: 0.86 }], ch: ['math', { op: 'multiply', b: 0.55 }], cap: ['cone', { sides: 4, top: 0 }], cy: ['math', { op: 'multiply_add', b: 1.12 }], ch2: ['math', { op: 'multiply', b: 0.27 }], cm: ['combine_xyz'], capped: ['transform', { rotation: [0, 45, 0] }], whole: ['join'], posts: ['instance_on_points'],
        kt: ['curve_to_points', { mode: 'length' }], kx: ['math', { op: 'multiply', b: 0.55 }], out2: ['curve_drawn', { points: '-0.5 0, 0.5 0, 0.5 0.88, 0 1, -0.5 0.88', smooth: false, closed: true }], face: ['fill_curve'], thick: ['solidify', { thickness: 4, offset: 0 }], ks: ['combine_xyz', { z: 1 }], ksize: ['transform'], kb: ['bevel', { width: 0.8, segments: 2, angle: 40 }], pickets: ['instance_on_points'],
        r1: ['math', { op: 'multiply', b: 0.28 }], r2: ['math', { op: 'multiply', b: 0.76 }], v1: ['combine_xyz'], v2: ['combine_xyz'], l1: ['transform'], l2: ['transform'], both: ['join'], rs: ['math', { op: 'multiply', b: 0.7 }], section: ['curve_rectangle', { width: 5, round: 1, steps: 2, plane: 'front' }], rails: ['curve_to_mesh'],
        all: ['join'], look: ['set_material', { finish: 'matte', roughness: 0.7 }]
      }, `${FROM_LINE}; line.Curve > up.geometry; up > pt.geometry; in.Posts apart > pt.length; in.Height > tall.a; in.Height > ph.a; in.Post size > ps.x; tall > ps.y; in.Post size > ps.z; ps > post.size; post > pr.geometry; ph > pm.y; pr.geometry > stand.geometry; pm > stand.translation; stand > whole.geometry
        in.Post size > cw.a; in.Post size > ch.a; in.Post size > ch2.a; cw > cap.bottom; ch > cap.height; in.Height > cy.a; ch2 > cy.c; cy > cm.y; cap.geometry > capped.geometry; cm > capped.translation; capped > whole.geometry; pt.geometry > posts.points; whole > posts.instance; pt.rotation > posts.rotation; posts > all.geometry
        up > kt.geometry; in.Pickets apart > kt.length; in.Pickets apart > kx.a; kx > ks.x; in.Height > ks.y; out2 > face.geometry; face > ksize.geometry; ks > ksize.scale; ksize > thick.geometry; thick.geometry > kb.geometry; kt.geometry > pickets.points; kb.geometry > pickets.instance; kt.rotation > pickets.rotation; pickets > all.geometry
        in.Height > r1.a; in.Height > r2.a; r1 > v1.y; r2 > v2.y; up > l1.geometry; v1 > l1.translation; up > l2.geometry; v2 > l2.translation; l1 > both.geometry; l2 > both.geometry; in.Post size > rs.a; rs > section.height; both > rails.geometry; section > rails.profile; rails.geometry > all.geometry
        all > look.geometry; in.Colour > look.color; look > out.Geometry`)
    })
  },
  {
    id: 'chain', label: 'Chain', note: 'Links through links along a line. On a curve it follows it.',
    make: () => ({
      inputs: [...LENGTH, num('Link', 46, 4, 400, 1, 'Length of one link.'), num('Wire', 4.5, 0.3, 60, 0.1), { name: 'Twist', kind: 'float', default: 0, min: -90, max: 90 }, color('Metal', '#b9bcc2')],
      groups: [LINE],
      ...level({
        ...along, two: ['math', { op: 'multiply', b: 2 }], gap: ['math', { op: 'subtract' }], w: ['math', { op: 'multiply', b: 0.56 }], round: ['math', { op: 'multiply', b: 0.499 }], ring: ['curve_rectangle', { plane: 'front', steps: 10 }], link: ['curve_to_mesh', { sides: 16 }], inner: ['math', { op: 'subtract' }], spots: ['curve_to_points', { mode: 'length' }],
        i: ['index'], odd: ['math', { op: 'modulo', b: 2 }], q: ['math', { op: 'multiply', b: 90 }], tw: ['math', { op: 'multiply' }], sum: ['math', { op: 'add' }], turn: ['axis_angle', { axis: [0, 0, 1] }], lay: ['transform', { rotation: [90, 0, 0] }], turned: ['rotate_rotation'], copies: ['instance_on_points'], look: ['set_material', { finish: 'polished-metal', roughness: 0.22, metalness: 1 }]
      }, `${FROM_LINE}; in.Wire > two.a; in.Link > gap.a; two > gap.b; in.Link > w.a; w > round.a; w > ring.width; gap > ring.height; w > round.a; round > ring.round; ring > link.geometry; in.Wire > link.radius
        gap > inner.a; two > inner.b; line.Curve > spots.geometry; inner > spots.length; i > odd.a; odd > q.a; i > tw.a; in.Twist > tw.b; q > sum.a; tw > sum.b; sum > turn.angle; spots.rotation > turned.rotation; turn > turned.by
        spots.geometry > copies.points; link.geometry > lay.geometry; lay > look.geometry; in.Metal > look.color; look > copies.instance; turned > copies.rotation; copies > out.Geometry`)
    })
  },
  {
    id: 'rope', label: 'Rope', note: 'Strands wound round each other along a line. On a curve it follows it.',
    make: () => ({
      inputs: [...LENGTH, num('Thickness', 16, 1, 200, 0.5), int('Strands', 3, 2, 7), num('Winding', 90, 10, 1000, 1, 'Length of one full turn.'), color('Colour', '#b39364')],
      groups: [LINE, group('strand', 'One strand', [int('Index', 0, 0, 9), int('Strands', 3, 2, 7), num('Thickness', 16, 1, 200), num('Winding', 90, 1, 1000), { name: 'Along', kind: 'geometry' }], [{ name: 'Strand', kind: 'geometry' }], {
        share: ['math', { op: 'divide', a: 360 }], at: ['math', { op: 'multiply' }], cp: ['curve_parameter'], turns: ['math', { op: 'divide' }], deg: ['math', { op: 'multiply', b: 360 }], tilt: ['math', { op: 'add' }], twist: ['set_curve_tilt'],
        r: ['math', { op: 'multiply', b: 0.5 }], c: ['curve_circle', { plane: 'front', points: 14, radius: 1 }], rr: ['math', { op: 'multiply', b: 0.56 }], move: ['combine_xyz'], off: ['transform'], body: ['curve_to_mesh']
      }, `in.Strands > share.b; share > at.a; in.Index > at.b; cp.length > turns.a; in.Winding > turns.b; turns > deg.a; deg > tilt.a; at > tilt.b; in.Along > twist.geometry; tilt > twist.tilt
        in.Thickness > r.a; r > rr.a; r > move.x; c > off.geometry; move > off.translation; rr > off.scale; twist > body.geometry; off > body.profile; body.geometry > out.Strand`)],
      ...level({ ...along, step: ['math', { op: 'multiply', b: 0.04 }], fine: ['resample', { mode: 'length' }], n: ['points'], each: ['for_each', { over: 'point', group: 'strand' }], smooth: ['smooth_shade', { angle: 80 }], look: ['set_material', { finish: 'matte', roughness: 0.85 }] },
        `${FROM_LINE}; line.Curve > fine.geometry; in.Winding > step.a; step > fine.length; in.Strands > n.count; n > each.geometry; in.Strands > each.Strands; in.Thickness > each.Thickness; in.Winding > each.Winding; fine > each.Along
        each.Strand > smooth.geometry; smooth > look.geometry; in.Colour > look.color; look > out.Geometry`)
    })
  },
  {
    id: 'cables', label: 'Hanging cables', note: 'A bundle of cables between two ends, each with its own sag, thickness and colour.',
    make: () => ({
      inputs: [int('Cables', 12, 1, 200), num('Length', 800, 50, 5000), num('Sag', 220, 0, 2000), num('Spread', 60, 0, 1000), num('Thickness', 5, 0.3, 60, 0.1), color('One colour', '#1f2126'), color('Another', '#b4512e'), seed],
      groups: [group('cable', 'One cable', [int('Index', 0, 0, 999), num('Length', 800, 1, 5000), num('Sag', 220, 0, 2000), num('Spread', 60, 0, 1000), num('Thickness', 5, 0.1, 60), { name: 'A', kind: 'color' }, { name: 'B', kind: 'color' }, int('Seed', 1, 0, 999)], [{ name: 'Cable', kind: 'geometry' }], {
        k: ['integer_math', { op: 'multiply', b: 7 }], s: ['integer_math', { op: 'add' }], p1: ['combine_xyz', { x: 1 }], p2: ['combine_xyz', { x: 2 }], s2: ['integer_math', { op: 'add', b: 100 }], rs: ['white_noise'], rt: ['white_noise'], rc: ['white_noise'], yz: ['white_noise'], y2: ['white_noise'], z1: ['white_noise'], z2: ['white_noise'],
        s3: ['integer_math', { op: 'add', b: 200 }], s4: ['integer_math', { op: 'add', b: 300 }], s5: ['integer_math', { op: 'add', b: 400 }], s6: ['integer_math', { op: 'add', b: 500 }],
        o1: ['math', { op: 'multiply_add' }], o2: ['math', { op: 'multiply_add' }], o3: ['math', { op: 'multiply_add' }], o4: ['math', { op: 'multiply_add' }], neg: ['math', { op: 'multiply', b: -0.5 }], h: ['math', { op: 'multiply', b: 0.5 }], hl: ['math', { op: 'multiply', b: -0.5 }], q: ['math', { op: 'multiply', b: 0.2 }], ql: ['math', { op: 'multiply', b: -0.2 }],
        sag: ['map_range', { to_min: -0.7, to_max: -1.6 }], low: ['math', { op: 'multiply' }], y3: ['math', { op: 'add' }], y4: ['math', { op: 'add' }], a: ['combine_xyz'], b: ['combine_xyz'], c: ['combine_xyz'], d: ['combine_xyz'], line: ['curve_bezier', { points: 40 }], tk: ['map_range', { to_min: 0.6, to_max: 1.5 }], rad: ['math', { op: 'multiply' }], tube: ['curve_to_mesh', { sides: 12 }], which: ['compare', { op: 'greater', b: 0.7 }], col: ['switch', { data: 'color' }], tint: ['set_color', { domain: 'face' }]
      }, `in.Index > k.a; k > s.a; in.Seed > s.b; s > rs.seed; s > s2.a; s2 > rt.seed; s > s3.a; s3 > rc.seed; s > s4.a; s4 > yz.seed; s > s5.a; s5 > y2.seed; s > s6.a; s6 > z1.seed; s6 > z2.seed
        p1 > rs.vector; p1 > rt.vector; p1 > rc.vector; p1 > yz.vector; p1 > y2.vector; p1 > z1.vector; p2 > z2.vector
        in.Spread > neg.a; yz > o1.a; in.Spread > o1.b; neg > o1.c; y2 > o2.a; in.Spread > o2.b; neg > o2.c; z1 > o3.a; in.Spread > o3.b; neg > o3.c; z2 > o4.a; in.Spread > o4.b; neg > o4.c
        in.Length > h.a; in.Length > hl.a; in.Length > q.a; in.Length > ql.a; rs > sag.value; sag > low.a; in.Sag > low.b; o1 > y3.a; low > y3.b; o2 > y4.a; low > y4.b
        hl > a.x; o1 > a.y; o3 > a.z; ql > b.x; y3 > b.y; o3 > b.z; q > c.x; y4 > c.y; o4 > c.z; h > d.x; o2 > d.y; o4 > d.z; a > line.start; b > line.pull_start; c > line.pull_end; d > line.end
        rt > tk.value; tk > rad.a; in.Thickness > rad.b; line > tube.geometry; rad > tube.radius; rc > which.a; which > col.switch; in.A > col.no; in.B > col.yes; tube.geometry > tint.geometry; col > tint.color; tint > out.Cable`)],
      ...level({ n: ['points'], each: ['for_each', { over: 'point', group: 'cable' }], look: ['set_material', { color: '#ffffff', finish: 'rubber', roughness: 0.5 }] },
        `in.Cables > n.count; n > each.geometry; in.Length > each.Length; in.Sag > each.Sag; in.Spread > each.Spread; in.Thickness > each.Thickness; in.One colour > each.A; in.Another > each.B; in.Seed > each.Seed; each.Cable > look.geometry; look > out.Geometry`)
    })
  },
  {
    id: 'bolts', label: 'Bolts on a circle', note: 'Hex bolts with washers, evenly round a flange with a hole in it.',
    make: () => ({
      inputs: [int('Bolts', 8, 1, 60), num('Circle', 150, 5, 2000), num('Bolt size', 26, 2, 300), num('Flange', 200, 10, 2500), num('Hole', 90, 0, 2000), num('Thickness', 22, 1, 300), { name: 'Plate', kind: 'color', default: '#6f747c' }, color('Bolt colour', '#c8a765')],
      ...level({
        r: ['math', { op: 'multiply', b: 0.5 }], hh: ['math', { op: 'multiply', b: 0.32 }], hy: ['math', { op: 'multiply', b: 0.27 }], head: ['cylinder', { sides: 6 }], bw: ['math', { op: 'multiply', b: 0.05 }], hb: ['bevel', { segments: 3 }], hp: ['combine_xyz'], ha: ['transform'],
        wr: ['math', { op: 'multiply', b: 0.72 }], wh: ['math', { op: 'multiply', b: 0.1 }], wy: ['math', { op: 'multiply', b: 0.05 }], washer: ['cylinder', { sides: 48 }], wb: ['bevel', { segments: 2 }], ww: ['math', { op: 'multiply', b: 0.025 }], wp: ['combine_xyz'], wa: ['transform'], bolt: ['join'], bl: ['set_material', { finish: 'satin-metal', metalness: 1, roughness: 0.28 }],
        half: ['math', { op: 'multiply', b: 0.5 }], lift: ['combine_xyz'], up: ['transform'], ring: ['array', { mode: 'circle', axis: 'y' }], turns: ['random_value', { data: 'vector', min: [0, 0, 0], max: [0, 60, 0] }], vary: ['rotate_instances'],
        o: ['curve_circle', { points: 128 }], i: ['curve_circle', { points: 96 }], face: ['join'], fill: ['fill_curve'], thick: ['solidify', { offset: 0 }], pb: ['bevel', { width: 1.6, segments: 3, angle: 50 }], pl: ['set_material', { finish: 'satin-metal', metalness: 1, roughness: 0.38 }], all: ['join']
      }, `in.Bolt size > r.a; in.Bolt size > hh.a; in.Bolt size > hy.a; in.Bolt size > bw.a; r > head.radius; hh > head.height; head.geometry > hb.geometry; bw > hb.width; hy > hp.y; hb.geometry > ha.geometry; hp > ha.translation
        in.Bolt size > wr.a; in.Bolt size > wh.a; in.Bolt size > wy.a; in.Bolt size > ww.a; wr > washer.radius; wh > washer.height; washer.geometry > wb.geometry; ww > wb.width; wy > wp.y; wb.geometry > wa.geometry; wp > wa.translation; ha > bolt.geometry; wa > bolt.geometry; bolt > bl.geometry; in.Bolt colour > bl.color
        in.Thickness > half.a; half > lift.y; bl > ring.geometry; in.Bolts > ring.count; in.Circle > ring.radius; ring.geometry > vary.geometry; turns > vary.rotation; vary > up.geometry; lift > up.translation; up > all.geometry
        in.Flange > o.radius; in.Hole > i.radius; o > face.geometry; i > face.geometry; face > fill.geometry; fill > thick.geometry; in.Thickness > thick.thickness; thick.geometry > pb.geometry; pb.geometry > pl.geometry; in.Plate > pl.color; pl > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'city', label: 'City block', note: 'Buildings of different heights with floors and windows, on a grid of streets.',
    make: () => ({
      inputs: [int('Across', 6, 1, 30), int('Deep', 6, 1, 30), num('Plot', 90, 10, 1000), num('Street', 34, 0, 500), num('Lowest', 60, 10, 2000), num('Highest', 380, 10, 5000), num('Floor height', 16, 4, 200), color('Walls', '#cfc7ba'), color('Glass', '#27394a'), seed],
      groups: [group('building', 'One building', [{ name: 'Position', kind: 'vector' }, int('Index', 0, 0, 999), num('Plot', 90, 1, 1000), num('Street', 34, 0, 500), num('Lowest', 60, 1, 2000), num('Highest', 380, 1, 5000), num('Floor height', 16, 1, 200), { name: 'Walls', kind: 'color' }, { name: 'Glass', kind: 'color' }, int('Seed', 1, 0, 999)], [{ name: 'Building', kind: 'geometry' }], {
        rh: ['white_noise'], s2: ['integer_math', { op: 'add', b: 50 }], rw: ['white_noise'], s3: ['integer_math', { op: 'add', b: 90 }], rd: ['white_noise'], s4: ['integer_math', { op: 'add', b: 130 }], rt: ['white_noise'],
        curve: ['float_curve', { curve: [[0, 0], [0.7, 0.35], [1, 1]] }], h: ['map_range'], floors: ['math', { op: 'divide' }], nf: ['math', { op: 'ceil' }], real: ['math', { op: 'multiply' }], w: ['map_range', { to_min: 0.72, to_max: 1 }], d: ['map_range', { to_min: 0.72, to_max: 1 }], ww: ['math', { op: 'multiply' }], dd: ['math', { op: 'multiply' }], size: ['combine_xyz'], cols: ['math', { op: 'divide', b: 15 }], nc: ['math', { op: 'max', b: 1 }], cold: ['math', { op: 'divide', b: 15 }], ncd: ['math', { op: 'max', b: 1 }],
        box: ['cube'], half: ['math', { op: 'multiply', b: 0.5 }], y: ['combine_xyz'], up: ['transform'], top: ['facing', { angle: 45 }], bottom: ['facing', { direction: [0, -1, 0], angle: 45 }], caps: ['boolean_math', { op: 'or' }], sides: ['boolean_math', { op: 'not' }],
        edge: ['math', { op: 'multiply', b: 0.13 }], wall: ['set_material', { finish: 'matte', roughness: 0.8 }], win: ['inset', { mode: 'faces', depth: -1.2 }], glass: ['set_material', { finish: 'gloss', roughness: 0.08, metalness: 0.1 }], roof: ['inset', { mode: 'region', amount: 3, depth: -4 }], topf: ['facing', { angle: 20 }], tone: ['map_range', { to_min: 0.72, to_max: 1 }], grey: ['combine_color'], tint: ['set_color', { domain: 'face' }],
        bw: ['math', { op: 'multiply', b: 0.3 }], bs: ['combine_xyz', { y: 14 }], hut: ['cube'], hy: ['math', { op: 'add', b: 3 }], hp: ['combine_xyz'], hx: ['math', { op: 'multiply', b: 0.16 }], hutUp: ['transform'], hutWall: ['set_material', { finish: 'matte', roughness: 0.85 }], both: ['join'], place: ['transform']
      }, `in.Position > rh.vector; in.Position > rw.vector; in.Position > rd.vector; in.Position > rt.vector; in.Seed > rh.seed; in.Seed > s2.a; s2 > rw.seed; in.Seed > s3.a; s3 > rd.seed; in.Seed > s4.a; s4 > rt.seed
        rh > curve.value; curve > h.value; in.Lowest > h.to_min; in.Highest > h.to_max; h > floors.a; in.Floor height > floors.b; floors > nf.a; nf > real.a; in.Floor height > real.b; rw > w.value; rd > d.value; w > ww.a; in.Plot > ww.b; d > dd.a; in.Plot > dd.b; ww > size.x; real > size.y; dd > size.z; ww > cols.a; cols > nc.a; dd > cold.a; cold > ncd.a
        size > box.size; nc > box.cuts_x; nf > box.cuts_y; ncd > box.cuts_z; real > half.a; half > y.y; box > up.geometry; y > up.translation; top > caps.a; bottom > caps.b; caps > sides.a
        rt > tone.value; tone > grey.x; tone > grey.y; tone > grey.z; up > wall.geometry; in.Walls > wall.color; wall > win.geometry; sides > win.selection; in.Floor height > edge.a; edge > win.amount; win.geometry > glass.geometry; win.top > glass.selection; in.Glass > glass.color; glass > roof.geometry; topf > roof.selection; roof.geometry > tint.geometry; grey > tint.color; tint > both.geometry
        ww > bw.a; bw > bs.x; bw > bs.z; bs > hut.size; real > hy.a; ww > hx.a; hx > hp.x; hy > hp.y; hut > hutUp.geometry; hp > hutUp.translation; hutUp > hutWall.geometry; in.Walls > hutWall.color; hutWall > both.geometry
        both > place.geometry; in.Position > place.translation; place > out.Building`)],
      ...level({
        pitch: ['math', { op: 'add' }], gap: ['combine_xyz', { y: 1 }], plots: ['point_grid', { y: 1 }], each: ['for_each', { over: 'point', group: 'building' }],
        gw: ['math', { op: 'multiply_add' }], gd: ['math', { op: 'multiply_add' }], gs: ['combine_xyz', { y: 6 }], ground: ['cube'], down: ['transform', { translation: [0, -3, 0] }], tar: ['set_material', { color: '#3a3c40', finish: 'matte', roughness: 0.95 }], pw: ['math', { op: 'multiply_add', b: 1, c: 12 }], ps: ['combine_xyz', { y: 3 }], walk: ['cube'], wb: ['bevel', { width: 1, segments: 2 }], wm: ['set_material', { color: '#8d8b86', finish: 'matte', roughness: 0.9 }], walks: ['instance_on_points'], wl: ['transform', { translation: [0, 0.2, 0] }], all: ['join']
      }, `in.Plot > pitch.a; in.Street > pitch.b; pitch > gap.x; pitch > gap.z; in.Across > plots.x; in.Deep > plots.z; gap > plots.spacing; plots > each.geometry; in.Plot > each.Plot; in.Street > each.Street; in.Lowest > each.Lowest; in.Highest > each.Highest; in.Floor height > each.Floor height; in.Walls > each.Walls; in.Glass > each.Glass; in.Seed > each.Seed; each.Building > all.geometry
        pitch > gw.a; in.Across > gw.b; in.Street > gw.c; pitch > gd.a; in.Deep > gd.b; in.Street > gd.c; gw > gs.x; gd > gs.z; gs > ground.size; ground > down.geometry; down > tar.geometry; tar > all.geometry
        in.Plot > pw.a; pw > ps.x; pw > ps.z; ps > walk.size; walk > wb.geometry; wb.geometry > wm.geometry; plots > walks.points; wm > walks.instance; walks > wl.geometry; wl > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'bricks', label: 'Brick wall', note: 'Bricks laid half over half in mortar, each a little different.',
    make: () => ({
      inputs: [int('Across', 14, 1, 300), int('High', 14, 1, 300), num('Brick', 48, 5, 500), num('Joint', 4, 0, 60, 0.5), num('Uneven', 1, 0, 6, 0.1), color('Brick colour', '#a4533a'), color('Mortar', '#b9b1a4'), seed],
      ...level({
        bh: ['math', { op: 'multiply', b: 0.31 }], bd: ['math', { op: 'multiply', b: 0.46 }], size: ['combine_xyz'], box: ['cube', { cuts_x: 6, cuts_y: 2, cuts_z: 3 }], soft: ['bevel', { segments: 2 }], bw: ['math', { op: 'multiply', b: 0.035 }], look: ['set_material', { finish: 'matte', roughness: 0.92 }],
        px: ['math', { op: 'add' }], py: ['math', { op: 'add' }], gap: ['combine_xyz', { z: 1 }], spots: ['point_grid', { z: 1, brick: true }], n: ['math', { op: 'multiply', b: -1 }], lo: ['combine_xyz'], hi: ['combine_xyz'], turn: ['random_value', { data: 'vector' }], z: ['math', { op: 'multiply', b: 1.6 }], nz: ['math', { op: 'multiply', b: -1.6 }], zl: ['combine_xyz'], zh: ['combine_xyz'], out2: ['random_value', { data: 'vector' }], s2: ['integer_math', { op: 'add', b: 9 }], moved: ['set_position'], copies: ['instance_on_points'], tone: ['random_value', { data: 'color', from: '#8f7f78', to: '#ffffff' }], tint: ['set_color', { domain: 'instance' }],
        mw: ['math', { op: 'multiply' }], mh: ['math', { op: 'multiply' }], md: ['math', { op: 'multiply', b: 0.84 }], ms: ['combine_xyz'], back: ['cube'], ml: ['set_material', { finish: 'matte', roughness: 1 }], all: ['join']
      }, `in.Brick > bh.a; in.Brick > bd.a; in.Brick > size.x; bh > size.y; bd > size.z; size > box.size; in.Brick > bw.a; box > soft.geometry; bw > soft.width; soft.geometry > look.geometry; in.Brick colour > look.color
        in.Brick > px.a; in.Joint > px.b; bh > py.a; in.Joint > py.b; px > gap.x; py > gap.y; in.Across > spots.x; in.High > spots.y; gap > spots.spacing
        in.Uneven > n.a; n > lo.x; n > lo.y; n > lo.z; in.Uneven > hi.x; in.Uneven > hi.y; in.Uneven > hi.z; lo > turn.min; hi > turn.max; in.Seed > turn.seed; in.Uneven > z.a; in.Uneven > nz.a; nz > zl.z; z > zh.z; zl > out2.min; zh > out2.max; in.Seed > s2.a; s2 > out2.seed; spots > moved.geometry; out2 > moved.offset
        moved > copies.points; look > copies.instance; turn > copies.rotation; copies > tint.geometry; tone > tint.color; in.Seed > tone.seed; tint > all.geometry
        px > mw.a; in.Across > mw.b; py > mh.a; in.High > mh.b; bd > md.a; mw > ms.x; mh > ms.y; md > ms.z; ms > back.size; back > ml.geometry; in.Mortar > ml.color; ml > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'stairs', label: 'Spiral stairs', note: 'Steps round a middle post, with a handrail and balusters.',
    make: () => ({
      inputs: [int('Steps', 24, 2, 300), num('Rise', 22, 2, 200), num('Radius', 170, 20, 2000), num('Turn', 22, 2, 90, 0.5, 'Degrees from step to step.'), num('Rail height', 95, 0, 500), color('Wood', '#a9794a'), color('Metal', '#2b2d31')],
      ...level({
        n: ['points'], i: ['index'], y: ['math', { op: 'multiply' }], at: ['combine_xyz'], deg: ['math', { op: 'multiply' }], rot: ['combine_xyz'], spots: ['points'],
        half: ['math', { op: 'multiply', b: 0.55 }], hr: ['math', { op: 'multiply', b: 0.5 }], shape: ['curve_arc', { points: 14 }], ts: ['math', { op: 'multiply', b: 1.15 }], st: ['math', { op: 'multiply', b: -0.575 }], tip: ['points', { count: 1 }], hull: ['convex_hull'], arcm: ['join'], tread: ['solidify', { thickness: 7, offset: -1 }], tb: ['bevel', { width: 1.4, segments: 3, angle: 35 }], tw: ['set_material', { finish: 'soft-plastic', roughness: 0.45 }], bar: ['cylinder', { radius: 2.4, sides: 14 }], bx: ['math', { op: 'multiply', b: 0.95 }], by: ['math', { op: 'multiply', b: 0.5 }], bp: ['combine_xyz'], bm: ['transform'], bmat: ['set_material', { finish: 'satin-metal', metalness: 0.9, roughness: 0.4 }], one: ['join'], steps: ['instance_on_points'],
        top: ['math', { op: 'multiply_add' }], post: ['cylinder', { radius: 11, sides: 40 }], ph: ['math', { op: 'multiply', b: 0.5 }], pp: ['combine_xyz'], pm: ['transform'], pmat: ['set_material', { finish: 'satin-metal', metalness: 0.9, roughness: 0.4 }],
        ln: ['math', { op: 'subtract', b: 1 }], turns: ['math', { op: 'multiply' }], ft: ['math', { op: 'divide', b: 360 }], rh: ['math', { op: 'multiply' }], rail: ['points', { count: 1 }], rk: ['math', { op: 'multiply', b: 8 }], ptc: ['math', { op: 'add', b: 1 }], rp: ['points'], ri: ['index'], rf: ['math', { op: 'divide', b: 8 }], ra: ['math', { op: 'multiply' }], ry: ['math', { op: 'multiply_add' }], rv: ['combine_xyz'], rr: ['combine_xyz'], rx: ['rotate_vector'], ryv: ['combine_xyz'], rsum: ['vector_math', { op: 'add' }], line: ['points_to_curves'], hand: ['curve_to_mesh', { radius: 5, sides: 16 }], hmat: ['set_material', { finish: 'soft-plastic', roughness: 0.35 }], all: ['join']
      }, `in.Steps > spots.count; i > y.a; in.Rise > y.b; y > at.y; at > spots.position; i > deg.a; in.Turn > deg.b; deg > rot.y
        in.Turn > ts.a; in.Turn > st.a; in.Radius > shape.radius; st > shape.start; ts > shape.sweep; shape > arcm.geometry; tip > arcm.geometry; arcm > hull.geometry; hull > tread.geometry; tread.geometry > tb.geometry; tb.geometry > tw.geometry; in.Wood > tw.color; tw > one.geometry
        in.Rail height > bar.height; in.Radius > bx.a; in.Rail height > by.a; bx > bp.x; by > bp.y; bar.geometry > bm.geometry; bp > bm.translation; bm > bmat.geometry; in.Metal > bmat.color; bmat > one.geometry; spots > steps.points; one > steps.instance; rot > steps.rotation; steps > all.geometry
        in.Steps > top.a; in.Rise > top.b; in.Rail height > top.c; top > post.height; top > ph.a; ph > pp.y; post.geometry > pm.geometry; pp > pm.translation; pm > pmat.geometry; in.Metal > pmat.color; pmat > all.geometry
        in.Steps > ln.a; ln > rk.a; rk > ptc.a; ptc > rp.count; ri > rf.a; rf > ra.a; in.Turn > ra.b; rf > ry.a; in.Rise > ry.b; in.Rail height > ry.c; bx > rv.x; ra > rr.y; rv > rx.vector; rr > rx.rotation; ry > ryv.y; rx > rsum.a; ryv > rsum.b; rsum.vector > rp.position; rp > line.geometry; line > hand.geometry; hand.geometry > hmat.geometry; in.Wood > hmat.color; hmat > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'beads', label: 'Beads', note: 'Balls strung on a line, small to large to small. On a curve it follows it.',
    make: () => ({
      inputs: [...LENGTH, int('Beads', 27, 1, 2000), num('Size', 17, 1, 300, 0.5), num('Ends', 0.45, 0.05, 1, 0.01, 'Size of the outermost ones.'), color('Colour', '#e9e2d6')],
      groups: [LINE],
      ...level({ ...along, spots: ['curve_to_points', { mode: 'count' }], i: ['index'], less: ['math', { op: 'subtract', b: 1 }], share: ['math', { op: 'divide' }], hump: ['float_curve', { curve: [[0, 0], [0.5, 1], [1, 0]] }], grow: ['map_range'], size: ['math', { op: 'multiply' }], ball: ['sphere', { radius: 1, segments: 48, rings: 24 }], look: ['set_material', { finish: 'pearl' }], copies: ['instance_on_points'], cord: ['curve_to_mesh', { sides: 10 }], cr: ['math', { op: 'multiply', b: 0.08 }], cl: ['set_material', { color: '#6b5a45', finish: 'matte', roughness: 0.9 }], all: ['join'] },
        `${FROM_LINE}; line.Curve > spots.geometry; in.Beads > spots.count; in.Beads > less.a; i > share.a; less > share.b; share > hump.value; hump > grow.value; in.Ends > grow.to_min; grow > size.a; in.Size > size.b; ball > look.geometry; in.Colour > look.color; look > copies.instance; spots.geometry > copies.points; size > copies.scale; copies > all.geometry
        in.Size > cr.a; line.Curve > cord.geometry; cr > cord.radius; cord.geometry > cl.geometry; cl > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'panels', label: 'Machine panels', on: true, note: 'Cuts the object\'s faces into panels and pushes them in and out, like the hull of a machine.',
    make: () => ({
      inputs: [own, num('Panel', 24, 2, 400, 1, 'About how big a panel is.'), num('Share', 0.55, 0, 1, 0.01, 'How many faces become panels.'), num('Rim', 2.5, 0.2, 100, 0.1), num('Depth', 6, 0, 200, 0.5), num('Edge', 1, 0, 20, 0.1), seed],
      ...level({
        cut: ['subdivide', { mode: 'size' }], p: ['position'], n: ['normal'], per: ['vector_math', { op: 'divide' }], lift: ['vector_math', { op: 'scale', scale: 0.31 }], at: ['vector_math', { op: 'add' }], aside: ['vector_math', { op: 'add', b: [0.137, 0.137, 0.137] }], cell: ['vector_math', { op: 'floor' }],
        half: ['vector_math', { op: 'add', b: [0.5, 0.5, 0.5] }], way: ['vector_math', { op: 'floor' }], apart: ['vector_math', { op: 'scale', scale: 17 }], key: ['vector_math', { op: 'add' }], hash: ['white_noise'], number: ['math', { op: 'multiply', b: 1000000 }], whole: ['math', { op: 'floor' }],
        keep: ['store', { name: 'panel', data: 'int', domain: 'face' }], split: ['split_to_instances', { by: 'number' }], loose: ['realize'], id: ['named_value', { name: 'panel', data: 'int' }],
        info: ['face_info'], area: ['accumulate'], square: ['math', { op: 'power', b: 2 }], least: ['math', { op: 'multiply', b: 0.3 }], large: ['compare', { op: 'greater' }], s1: ['integer_math', { op: 'add', b: 3 }], s2: ['integer_math', { op: 'add', b: 7 }], chance: ['white_noise'], pick: ['compare', { op: 'less' }], both: ['boolean_math', { op: 'and' }], four: ['compare', { data: 'int', op: 'equal', b: 4 }], mark: ['store', { name: 'square', data: 'bool', domain: 'face' }], squares: ['named_value', { name: 'square', data: 'bool' }], fit: ['boolean_math', { op: 'and' }],
        ins: ['inset', { mode: 'region' }], luck: ['white_noise'], out3: ['math', { op: 'multiply', b: 1.35 }], signed: ['math', { op: 'add', b: -0.35 }], push: ['math', { op: 'multiply' }], move: ['extrude', { mode: 'region' }], sign: ['math', { op: 'sign' }], rise: ['math', { op: 'multiply' }], soft: ['inset', { mode: 'region' }], join: ['merge_by_distance', { distance: 0.02 }], clean: ['remove_value', { name: 'panel' }], clean2: ['remove_value', { name: 'square' }]
      },
        `in.Geometry > mark.geometry; info.corners > four.a; four > mark.value; mark > cut.geometry; in.Panel > cut.size; p > per.a; in.Panel > per.b; n > lift.a; per.vector > at.a; lift.vector > at.b; at.vector > aside.a; aside.vector > cell.a; n > half.a; half.vector > way.a; way.vector > apart.a; cell.vector > key.a; apart.vector > key.b; key.vector > hash.vector; hash > number.a; number > whole.a
        cut > keep.geometry; whole > keep.value; keep > split.geometry; id.value > split.number; split > loose.geometry; info.area > area.value; id.value > area.group; in.Panel > square.a; square > least.a; area.total > large.a; least > large.b
        in.Seed > s1.a; in.Seed > s2.a; id.value > chance.vector; s1 > chance.seed; chance > pick.a; in.Share > pick.b; pick > both.a; large > both.b; loose > ins.geometry; both > fit.a; squares.value > fit.b; fit > ins.selection; in.Rim > ins.amount
        id.value > luck.vector; s2 > luck.seed; luck > out3.a; out3 > signed.a; signed > push.a; in.Depth > push.b; ins.geometry > move.geometry; ins.top > move.selection; push > move.distance
        signed > sign.a; sign > rise.a; in.Edge > rise.b; move.geometry > soft.geometry; move.top > soft.selection; in.Edge > soft.amount; rise > soft.depth; soft.geometry > join.geometry; join > clean.geometry; clean > clean2.geometry; clean2 > out.Geometry`)
    })
  },
  {
    id: 'wireframe', label: 'Wire frame', on: true, note: 'The object\'s edges as round bars with a ball at every corner.',
    make: () => ({
      inputs: [own, num('Bars', 3, 0.1, 60, 0.1), num('Balls', 6, 0, 100, 0.1), num('Angle', 10, 0, 180, 1, 'Only edges sharper than this; 0 for every edge.')],
      ...level({ weld: ['merge_by_distance'], e: ['edge_info'], sharp: ['compare', { op: 'greater_equal' }], open: ['boolean_math', { op: 'or' }], lines: ['edges_to_curves'], bars: ['curve_to_mesh', { sides: 12 }], ends: ['mesh_to_points'], use: ['delete', { domain: 'edge' }], not: ['boolean_math', { op: 'not' }], ball: ['sphere', { radius: 1, segments: 20, rings: 10 }], copies: ['instance_on_points'], all: ['join'] },
        `in.Geometry > weld.geometry; e.angle > sharp.a; in.Angle > sharp.b; sharp > open.a; e.boundary > open.b; weld > lines.geometry; open > lines.selection; lines > bars.geometry; in.Bars > bars.radius; bars.geometry > all.geometry
        lines > ends.geometry; ends > copies.points; ball > copies.instance; in.Balls > copies.scale; copies > all.geometry; all > out.Geometry`)
    })
  },
  {
    id: 'voxels', label: 'Blocks', on: true, note: 'The object rebuilt from little rounded blocks.',
    make: () => ({
      inputs: [own, num('Block', 14, 2, 200, 0.5), num('Gap', 0.06, 0, 0.9, 0.01), num('Round', 0.12, 0, 0.5, 0.01)],
      ...level({ fill: ['scatter_inside', { mode: 'grid' }], box: ['cube', { size: [1, 1, 1] }], soft: ['bevel', { segments: 3 }], less: ['math', { op: 'subtract', a: 1 }], size: ['math', { op: 'multiply' }], copies: ['instance_on_points'] },
        `in.Geometry > fill.geometry; in.Block > fill.spacing; box > soft.geometry; in.Round > soft.width; in.Gap > less.b; less > size.a; in.Block > size.b; fill > copies.points; soft.geometry > copies.instance; size > copies.scale; copies > out.Geometry`)
    })
  }
]

const made = new Map<string, GeoGraph>()
export function readyGraph(id: string): GeoGraph {
  const want = id.toLowerCase().replace(/[^a-z0-9]+/g, '-'), r = LIBRARY.find((x) => x.id === want || x.label.toLowerCase().replace(/[^a-z0-9]+/g, '-') === want)
  if (!r) throw new Error(`There is no ready graph "${id}". There are: ${LIBRARY.map((x) => x.id).join(', ')}.`)
  let g = made.get(r.id)
  if (!g) made.set(r.id, (g = cleanGeoGraph({ name: r.label, note: r.note, ...(r.make() as object) })))
  return g
}

/** A graph that hands the object through: where someone starts. */
export const emptyGraph = (): GeoGraph => cleanGeoGraph({ inputs: [own], ...level({}, 'in.Geometry > out.Geometry') })
