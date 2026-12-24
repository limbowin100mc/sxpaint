// 3D models outside the renderer: the files a model refers to (textures,
// buffers, material libraries), the asset library on disk, and Blender run
// in the background to read, write, change or render what three.js can't.

import { app, ipcMain } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import type { AssetRecord, AssetSummary, BlenderInfo, BlenderJob, BlenderResult, SiblingFile } from '../shared/ipc'
import { beNice, heavyThreads } from './power'

// ── Files next to a model ──────────────────────────────────────────────────

const SIBLING_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tga', '.tif', '.tiff', '.bin', '.mtl', '.ktx2', '.dds', '.exr', '.hdr'])
const SIBLING_DIRS = /^(textures?|tex|maps|images?|materials?|source)$/i

/** Files beside a model and in its texture folders that it may refer to. */
async function listSiblings(path: string): Promise<SiblingFile[]> {
  const out: SiblingFile[] = []
  const scan = async (dir: string, depth: number): Promise<void> => {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      return
    }
    for (const name of names.slice(0, 2000)) {
      const full = join(dir, name)
      let s
      try {
        s = await stat(full)
      } catch {
        continue
      }
      if (s.isDirectory()) {
        if (depth > 0 && SIBLING_DIRS.test(name)) await scan(full, depth - 1)
      } else if (SIBLING_EXTS.has(extname(name).toLowerCase()) && s.size < 256 * 1024 * 1024 && full !== path) {
        out.push({ name, path: full, size: s.size })
      }
      if (out.length >= 400) return
    }
  }
  await scan(dirname(path), 1)
  return out
}

// ── Asset library ──────────────────────────────────────────────────────────

const assetsDir = (): string => join(app.getPath('userData'), 'assets')
const safeId = (id: string): string => {
  if (!/^[a-z0-9_-]{1,64}$/i.test(id)) throw new Error(`"${id}" is not a valid asset id.`)
  return id
}

async function listAssets(): Promise<AssetSummary[]> {
  let names: string[] = []
  try {
    names = (await readdir(assetsDir())).filter((n) => n.endsWith('.json'))
  } catch {
    return []
  }
  const out: AssetSummary[] = []
  for (const n of names) {
    try {
      const a = JSON.parse(await readFile(join(assetsDir(), n), 'utf8')) as AssetRecord
      out.push({ id: a.id, name: a.name, kind: a.kind, tags: a.tags ?? [], created: a.created, thumb: a.thumb, slots: a.slots ?? [] })
    } catch {
      // A damaged asset file is skipped; the rest still list.
    }
  }
  return out.sort((a, b) => b.created - a.created)
}

async function getAsset(id: string): Promise<AssetRecord | null> {
  try {
    return JSON.parse(await readFile(join(assetsDir(), `${safeId(id)}.json`), 'utf8')) as AssetRecord
  } catch {
    return null
  }
}

async function saveAsset(a: AssetRecord): Promise<void> {
  if (!a || typeof a.name !== 'string' || !a.data) throw new Error('An asset needs a name and data.')
  await mkdir(assetsDir(), { recursive: true })
  await writeFile(join(assetsDir(), `${safeId(a.id)}.json`), JSON.stringify(a))
}

async function deleteAsset(id: string): Promise<boolean> {
  try {
    await unlink(join(assetsDir(), `${safeId(id)}.json`))
    return true
  } catch {
    return false
  }
}

// ── Blender ────────────────────────────────────────────────────────────────

let blenderCache: BlenderInfo | null | undefined

function blenderCandidates(): string[] {
  const list: string[] = []
  if (process.env['SXPAINT_BLENDER']) list.push(process.env['SXPAINT_BLENDER'])
  if (process.platform === 'win32') {
    for (const root of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env['LOCALAPPDATA'] && join(process.env['LOCALAPPDATA'], 'Programs')]) {
      if (!root) continue
      const base = join(root, 'Blender Foundation')
      list.push(base) // expanded below: every "Blender x.y" folder, newest first
    }
  } else if (process.platform === 'darwin') {
    list.push('/Applications/Blender.app/Contents/MacOS/Blender')
  } else {
    list.push('/usr/bin/blender', '/usr/local/bin/blender', '/snap/bin/blender')
  }
  return list
}

async function expandWindows(base: string): Promise<string[]> {
  try {
    const dirs = (await readdir(base)).filter((d) => /^blender/i.test(d))
    dirs.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    return dirs.map((d) => join(base, d, 'blender.exe'))
  } catch {
    return []
  }
}

function run(exe: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { windowsHide: true })
    beNice(child)
    let out = ''
    const add = (b: Buffer): void => {
      out += b.toString()
      if (out.length > 200_000) out = out.slice(-100_000)
    }
    child.stdout.on('data', add)
    child.stderr.on('data', add)
    const timer = setTimeout(() => {
      out += `\n(stopped after ${Math.round(timeoutMs / 1000)} s)`
      child.kill()
    }, timeoutMs)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: -1, out: String(e) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, out })
    })
  })
}

async function findBlender(): Promise<BlenderInfo | null> {
  if (blenderCache !== undefined) return blenderCache
  const tries: string[] = []
  for (const c of blenderCandidates()) {
    if (process.platform === 'win32' && !c.toLowerCase().endsWith('.exe')) tries.push(...(await expandWindows(c)))
    else tries.push(c)
  }
  for (const exe of tries) {
    if (!existsSync(exe)) continue
    const { code, out } = await run(exe, ['--version'], 30_000)
    const m = /Blender\s+(\d+\.\d+(?:\.\d+)?)/.exec(out)
    if (code === 0 && m) return (blenderCache = { path: exe, version: m[1] })
  }
  return (blenderCache = null)
}

/** The Python run inside Blender: reads args after "--", does one job, writes the result. */
const BLENDER_SCRIPT = String.raw`
import bpy, sys, json, os, math, traceback

args = json.loads(sys.argv[sys.argv.index("--") + 1])

def clear():
    bpy.ops.wm.read_factory_settings(use_empty=True)

def import_any(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=path)
    elif ext in (".glb", ".gltf"):
        # Joints already have their Y axis along the bone, as Blender's do; no marker shapes for them.
        if args.get("params", {}).get("fps"):
            # Keyframes land on whole frames, and leave at the rate they came in at.
            bpy.context.scene.render.fps = max(1, round(args["params"]["fps"]))
        have = bpy.ops.import_scene.gltf.get_rna_type().properties.keys()
        bpy.ops.import_scene.gltf(filepath=path, **{k: v for k, v in {"bone_heuristic": "BLENDER", "disable_bone_shape": True}.items() if k in have})
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    elif ext == ".stl":
        bpy.ops.wm.stl_import(filepath=path)
    elif ext == ".ply":
        bpy.ops.wm.ply_import(filepath=path)
    elif ext in (".usd", ".usda", ".usdc", ".usdz"):
        bpy.ops.wm.usd_import(filepath=path)
    elif ext == ".abc":
        bpy.ops.wm.alembic_import(filepath=path)
    elif ext == ".dae":
        bpy.ops.wm.collada_import(filepath=path)
    elif ext == ".x3d" or ext == ".wrl":
        bpy.ops.import_scene.x3d(filepath=path)
    else:
        raise RuntimeError("Blender can't read " + ext + " files here.")

def export_any(path, p):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.save_as_mainfile(filepath=path, check_existing=False)
    elif ext == ".glb":
        draco = bool(p.get("draco", False))
        bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", export_cameras=False, export_lights=False, export_draco_mesh_compression_enable=draco, export_draco_mesh_compression_level=6)
    elif ext == ".fbx" and p.get("character"):
        # Unreal drops Blender's armature object from the skeleton only when it is called Armature.
        for o in bpy.context.scene.objects:
            if o.type == "ARMATURE":
                o.name = "Armature"
                # ... and stands at the top; the empty nodes above it would become bones.
                at = o.matrix_world.copy()
                o.parent = None
                o.matrix_world = at
        while True:
            bare = [o for o in bpy.context.scene.objects if o.type == "EMPTY" and not o.children]
            if not bare:
                break
            for o in bare:
                bpy.data.objects.remove(o)
        if p.get("centimetres"):
            bpy.context.scene.unit_settings.scale_length = 0.01
        acts = [a for a in bpy.data.actions]
        bpy.ops.export_scene.fbx(filepath=path, path_mode="COPY", embed_textures=True, object_types={"ARMATURE", "MESH", "EMPTY"},
            add_leaf_bones=False, use_armature_deform_only=False, mesh_smooth_type="FACE",
            bake_anim=bool(acts), bake_anim_use_all_bones=True, bake_anim_use_nla_strips=False, bake_anim_use_all_actions=True,
            bake_anim_force_startend_keying=True, bake_anim_simplify_factor=0.0)
    elif ext == ".fbx":
        bpy.ops.export_scene.fbx(filepath=path, path_mode="COPY", embed_textures=True)
    elif ext == ".obj":
        bpy.ops.wm.obj_export(filepath=path)
    elif ext == ".stl":
        bpy.ops.wm.stl_export(filepath=path)
    elif ext == ".ply":
        bpy.ops.wm.ply_export(filepath=path)
    elif ext in (".usd", ".usda", ".usdc", ".usdz"):
        bpy.ops.wm.usd_export(filepath=path)
    elif ext == ".abc":
        bpy.ops.wm.alembic_export(filepath=path)
    else:
        raise RuntimeError("Blender can't write " + ext + " files here.")

def meshes():
    return [o for o in bpy.context.scene.objects if o.type == "MESH"]

def modify(steps):
    for o in meshes():
        bpy.context.view_layer.objects.active = o
        for s in steps:
            op = s.get("op")
            if op == "decimate":
                m = o.modifiers.new("sx", "DECIMATE"); m.ratio = max(0.01, min(1.0, float(s.get("ratio", 0.5))))
            elif op == "remesh":
                m = o.modifiers.new("sx", "REMESH"); m.mode = "VOXEL"
                d = o.dimensions; m.voxel_size = max(1e-4, float(s.get("detail", 0.02)) * max(d.x, d.y, d.z))
            elif op == "subdivide":
                m = o.modifiers.new("sx", "SUBSURF"); m.levels = m.render_levels = max(1, min(4, int(s.get("levels", 1))))
            elif op == "triangulate":
                m = o.modifiers.new("sx", "TRIANGULATE")
            elif op == "smooth":
                m = o.modifiers.new("sx", "SMOOTH"); m.iterations = max(1, min(50, int(s.get("iterations", 5)))); m.factor = 0.5
            elif op == "weld":
                m = o.modifiers.new("sx", "WELD"); m.merge_threshold = float(s.get("distance", 0.0001))
            elif op == "shade_smooth":
                for p in o.data.polygons: p.use_smooth = True
                continue
            elif op == "shade_flat":
                for p in o.data.polygons: p.use_smooth = False
                continue
            else:
                raise RuntimeError("Unknown step " + str(op))
            bpy.ops.object.modifier_apply(modifier=m.name)

def stats():
    tris = 0
    for o in meshes():
        o.data.calc_loop_triangles()
        tris += len(o.data.loop_triangles)
    return {"objects": len(meshes()), "triangles": tris}

S = 0.01  # sxpaint world pixels to metres, as its GLB export writes them

def to_b(p):
    from mathutils import Vector
    # y up, z toward the viewer -> Blender's z up, -y toward the viewer
    return Vector((p[0] * S, -p[2] * S, p[1] * S))

def aim(obj, frm, to):
    d = to_b(to) - to_b(frm)
    if d.length < 1e-9:
        d.z = -1
    obj.rotation_mode = "QUATERNION"
    obj.rotation_quaternion = d.to_track_quat("-Z", "Y")

def build_rig(rig, sc, cycles):
    from mathutils import Matrix
    for o in list(sc.objects):
        if o.type in ("CAMERA", "LIGHT"):
            bpy.data.objects.remove(o, do_unlink=True)
    m = rig["camera"]["matrix"]
    rot = Matrix(((m[0], m[4], m[8]), (m[1], m[5], m[9]), (m[2], m[6], m[10])))
    conv = Matrix(((1, 0, 0), (0, 0, -1), (0, 1, 0)))
    cd = bpy.data.cameras.new("sxpaint camera")
    cd.sensor_fit = "VERTICAL"
    cd.angle_y = float(rig["camera"]["yfov"])
    cd.clip_start = max(1e-4, float(rig["camera"]["near"]) * S)
    cd.clip_end = float(rig["camera"]["far"]) * S
    cam = bpy.data.objects.new("sxpaint camera", cd)
    sc.collection.objects.link(cam)
    mw = (conv @ rot).to_4x4()
    mw.translation = to_b((m[12], m[13], m[14]))
    cam.matrix_world = mw
    sc.camera = cam
    for i, l in enumerate(rig["lights"]):
        t = l["type"]
        kind = {"sun": "SUN", "point": "POINT", "spot": "SPOT", "area": "AREA"}[t]
        ld = bpy.data.lights.new("sxpaint light %d" % i, kind)
        ld.color = tuple(l["color"])
        I = float(l["intensity"])
        if t == "sun":
            ld.energy = I
            ld.angle = min(math.pi / 2, 2 * float(l.get("spread", 0)))
        elif t in ("point", "spot"):
            # Same light at the same place: candela over pixel distances to watts over metres.
            ld.energy = 4 * math.pi * I * S * S
            ld.shadow_soft_size = float(l.get("spread", 0)) * S
            if t == "spot":
                ld.spot_size = min(math.pi, 2 * float(l.get("angle", 0.5)))
                ld.spot_blend = float(l.get("blend", 0))
        else:
            w = float(l.get("width", 100)) * S
            h = float(l.get("height", 100)) * S
            ld.shape = "RECTANGLE"
            ld.size = w
            ld.size_y = h
            ld.energy = math.pi * w * h * I
        lo = bpy.data.objects.new(ld.name, ld)
        sc.collection.objects.link(lo)
        lo.location = to_b(l["position"])
        aim(lo, l["position"], l["target"])
    fl = rig.get("floor")
    if fl and cycles:
        bpy.ops.mesh.primitive_plane_add(size=float(fl["size"]) * S, location=to_b((0, 0, fl["z"])), rotation=(math.pi / 2, 0, 0))
        plane = bpy.context.active_object
        plane.name = "sxpaint shadow floor"
        plane.is_shadow_catcher = True

def render(p, out):
    sc = bpy.context.scene
    engine = p.get("engine", "cycles")
    if p.get("rig"):
        build_rig(p["rig"], sc, engine == "cycles")
    cams = [o for o in sc.objects if o.type == "CAMERA"]
    if not cams:
        raise RuntimeError("The scene has no camera.")
    sc.camera = sc.camera or cams[0]
    sc.render.engine = "CYCLES" if engine == "cycles" else "BLENDER_EEVEE"
    if engine == "cycles":
        sc.cycles.samples = max(1, int(p.get("samples", 128)))
        sc.cycles.use_denoising = bool(p.get("denoise", True))
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            for kind in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
                try:
                    prefs.compute_device_type = kind
                    prefs.get_devices()
                    if any(d.type == kind for d in prefs.devices):
                        for d in prefs.devices: d.use = d.type == kind
                        sc.cycles.device = "GPU"
                        break
                except Exception:
                    pass
        except Exception:
            pass
    sc.render.resolution_x = int(p["width"]); sc.render.resolution_y = int(p["height"]); sc.render.resolution_percentage = 100
    sc.render.film_transparent = bool(p.get("transparent", True))
    sc.render.image_settings.file_format = "PNG"; sc.render.image_settings.color_mode = "RGBA"
    sc.view_settings.view_transform = "Standard"
    w = bpy.data.worlds.new("sx") if not sc.world else sc.world
    sc.world = w
    w.use_nodes = True
    bg = w.node_tree.nodes.get("Background")
    world = (p.get("rig") or {}).get("world") or {"color": [0.85, 0.85, 0.88], "strength": 0.6}
    if bg:
        c = world["color"]
        bg.inputs[0].default_value = (c[0], c[1], c[2], 1)
        bg.inputs[1].default_value = float(world["strength"])
        env = world.get("env")
        env_path = p.get("files", {}).get(env) if env else world.get("env_path")
        if env_path and os.path.exists(env_path):
            nt = w.node_tree
            tex = nt.nodes.new("ShaderNodeTexEnvironment")
            tex.image = bpy.data.images.load(env_path)
            mapping = nt.nodes.new("ShaderNodeMapping")
            coords = nt.nodes.new("ShaderNodeTexCoord")
            # sxpaint and three.js start their panoramas half a turn from Blender's; sxpaint works this out.
            mapping.inputs["Rotation"].default_value = tuple(world.get("mapping", [0, 0, math.pi]))
            nt.links.new(coords.outputs["Generated"], mapping.inputs["Vector"])
            nt.links.new(mapping.outputs["Vector"], tex.inputs["Vector"])
            nt.links.new(tex.outputs["Color"], bg.inputs[0])
    for o in sc.objects:
        if o.type == "LIGHT":
            o.data.energy *= float(p.get("light_scale", 1.0))
    sc.render.filepath = out
    bpy.ops.render.render(write_still=True)
    fl = (p.get("rig") or {}).get("floor")
    if fl and engine == "cycles" and sc.render.film_transparent:
        soften_shadow(sc, out, float(fl.get("opacity", 1)))

def soften_shadow(sc, out, k):
    # The shadow catcher gives the full shadow; sxpaint draws it at strength k
    # (shade = k * (1 - lit), as its path tracer does). A quick Workbench render
    # of the objects alone tells the shadow apart from them.
    import numpy as np
    plane = bpy.data.objects.get("sxpaint shadow floor")
    if not plane or k >= 0.999:
        return
    full = bpy.data.images.load(out)
    W, H = full.size
    px = np.empty(W * H * 4, np.float32)
    full.pixels.foreach_get(px)
    px = px.reshape(-1, 4)
    plane.hide_render = True
    sc.render.engine = "BLENDER_WORKBENCH"
    try:
        sc.display.render_aa = "16"
    except Exception:
        pass
    mask_path = os.path.join(os.path.dirname(out), "objects-mask.png")
    sc.render.filepath = mask_path
    bpy.ops.render.render(write_still=True)
    m = bpy.data.images.load(mask_path)
    mp = np.empty(W * H * 4, np.float32)
    m.pixels.foreach_get(mp)
    A = mp.reshape(-1, 4)[:, 3]
    a1 = px[:, 3]
    shadow = np.clip((a1 - A) / np.maximum(1e-4, 1 - A), 0, 1)
    alpha = A + (1 - A) * shadow * k
    lit = px[:, :3] * a1[:, None]
    px[:, :3] = np.clip(lit / np.maximum(alpha, 1e-4)[:, None], 0, 1)
    px[:, 3] = alpha
    img = bpy.data.images.new("sxpaint render", W, H, alpha=True)
    img.pixels.foreach_set(px.ravel())
    img.filepath_raw = out
    img.file_format = "PNG"
    img.save()

result = {}
try:
    op = args["op"]
    if args.get("input"):
        clear()
        import_any(args["input"])
    if op == "convert":
        export_any(args["output"], args.get("params", {}))
    elif op == "modify":
        modify(args.get("steps", []))
        export_any(args["output"], args.get("params", {}))
    elif op == "render":
        render(args.get("params", {}), args["output"])
    elif op == "info":
        pass
    result = {"ok": True, "stats": stats()}
except Exception as e:
    traceback.print_exc()
    result = {"ok": False, "error": str(e)}
with open(args["result"], "w") as f:
    json.dump(result, f)
`

let blenderBusy: Promise<unknown> = Promise.resolve()

async function runBlender(job: BlenderJob): Promise<BlenderResult> {
  const info = await findBlender()
  if (!info) throw new Error('Blender is not installed (or not where sxpaint looks). Install it from blender.org, or set SXPAINT_BLENDER to blender.exe.')
  // One Blender at a time: two renders at once would fight over the GPU.
  const prev = blenderBusy
  let done!: () => void
  blenderBusy = new Promise<void>((r) => (done = r))
  await prev
  const dir = await mkdtemp(join(tmpdir(), 'sxpaint-blender-'))
  try {
    let input: string | undefined
    if (job.inputPath) input = job.inputPath
    else if (job.inputData) {
      input = join(dir, `in${job.inputExt ?? '.glb'}`)
      await writeFile(input, job.inputData)
    }
    const output = join(dir, `out${job.outputExt ?? '.glb'}`)
    const resultPath = join(dir, 'result.json')
    const script = join(dir, 'job.py')
    await writeFile(script, BLENDER_SCRIPT)
    const files: Record<string, string> = {}
    for (const f of job.extraFiles ?? []) {
      if (!/^[a-z0-9_.-]{1,64}$/i.test(f.name)) throw new Error(`"${f.name}" is not a valid file name.`)
      files[f.name] = join(dir, f.name)
      await writeFile(files[f.name], f.data)
    }
    const payload = JSON.stringify({ op: job.op, input, output, result: resultPath, steps: job.steps ?? [], params: { ...(job.params ?? {}), files } })
    const started = Date.now()
    const { out } = await run(info.path, ['-b', '-t', String(heavyThreads()), '--factory-startup', '--python-exit-code', '1', '--python', script, '--', payload], job.timeoutMs ?? 600_000)
    let result: { ok: boolean; error?: string; stats?: { objects: number; triangles: number } }
    try {
      result = JSON.parse(await readFile(resultPath, 'utf8'))
    } catch {
      throw new Error(`Blender stopped before finishing.\n${out.trim().split('\n').slice(-12).join('\n')}`)
    }
    if (!result.ok) throw new Error(`Blender: ${result.error}`)
    const data = job.op === 'info' ? undefined : new Uint8Array(await readFile(job.op === 'render' && !existsSync(output) ? `${output}.png` : output))
    return { data, ms: Date.now() - started, version: info.version, stats: result.stats, log: out.trim().split('\n').slice(-6).join('\n') }
  } finally {
    done()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export function registerModelIpc(): void {
  ipcMain.handle('model:siblings', (_e, path: string) => listSiblings(path))
  ipcMain.handle('assets:list', () => listAssets())
  ipcMain.handle('assets:get', (_e, id: string) => getAsset(id))
  ipcMain.handle('assets:save', (_e, a: AssetRecord) => saveAsset(a))
  ipcMain.handle('assets:delete', (_e, id: string) => deleteAsset(id))
  ipcMain.handle('blender:info', () => findBlender())
  ipcMain.handle('blender:run', (_e, job: BlenderJob) => runBlender(job))
}
