// 3D printing for the bridge (MCP check_print): measures a 3D layer's objects
// at print size, as export_3d { format: "stl" } would write them, and says
// what would fail on a printer. fix gives open shells a wall (solidify).

import { Vector3 } from 'three'
import { editor } from '../engine/editor'
import { disposeGroup, exportRoot, meshesOf } from './export3d'
import { addModifier } from './modeling'
import { checkSolid, type PrintReport } from './print-check'
import type { SceneLayer } from './scene-layer'

export class PrintInputError extends Error {}

const bad = (msg: string): never => {
  throw new PrintInputError(msg)
}

export interface PrintRequest {
  objects?: string[]
  /** Longest side of the print, mm. Default 100. */
  size_mm?: number
  min_wall?: number
  max_overhang?: number
  fix?: boolean
}

/** Grams of PLA per cm³. */
const PLA = 1.24

function measure(scene: SceneLayer, req: PrintRequest): { reports: { id: string; name: string; report: PrintReport }[]; pxToMm: number } {
  const size = req.size_mm ?? 100
  const { root } = exportRoot(scene, { format: 'stl', objects: req.objects, sizeMm: size })
  try {
    const reports: { id: string; name: string; report: PrintReport }[] = []
    const v = new Vector3()
    let longest = 0
    for (const mesh of meshesOf(root)) {
      const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry
      const src = g.getAttribute('position')
      const pos = new Float32Array(src.count * 3)
      for (let i = 0; i < src.count; i++) {
        v.fromBufferAttribute(src, i).applyMatrix4(mesh.matrixWorld)
        pos[i * 3] = v.x
        pos[i * 3 + 1] = v.y
        pos[i * 3 + 2] = v.z
      }
      if (g !== mesh.geometry) g.dispose()
      const report = checkSolid(pos, { minWall: req.min_wall, maxOverhang: req.max_overhang })
      longest = Math.max(longest, report.size.x, report.size.y, report.size.z)
      reports.push({ id: String(mesh.userData.sxId ?? ''), name: mesh.name, report })
    }
    // The scale from document pixels to millimetres, from the root's scale (one unit per pixel before it).
    const k = root.scale.x
    return { reports, pxToMm: k }
  } finally {
    disposeGroup(root)
  }
}

function problems(r: PrintReport, minWall: number, maxOverhang: number): string[] {
  const out: string[] = []
  if (r.openEdges) out.push(`It has ${r.openEdges} open edges: it isn't a closed solid (a flat card or an open shell). Give it a wall (fix: true adds a solidify step) or close it.`)
  if (r.badEdges) out.push(`${r.badEdges} edges join three or more faces; the slicer may read it wrongly. Remesh it (edit_mesh or blender_process).`)
  if (r.insideOut) out.push('Its surface faces inward. Flip its normals (edit_mesh) or rebuild it.')
  if (r.thinnest !== null && r.thinnest < minWall) out.push(`Walls go down to ${r.thinnest} mm (${Math.round(r.thinShare * 100)}% of the surface under ${minWall} mm); they may not print. Thicken it, or print it bigger.`)
  if (r.overhangShare > 0.05) out.push(`${Math.round(r.overhangShare * 100)}% of the surface hangs out over air further than ${maxOverhang}°: print with supports, or turn it.`)
  return out
}

export async function checkPrint(scene: SceneLayer, req: PrintRequest): Promise<Record<string, unknown>> {
  if (req.size_mm !== undefined && !(req.size_mm >= 1 && req.size_mm <= 2000)) bad('size_mm must be 1 to 2000 (the longest side of the print).')
  if (req.min_wall !== undefined && !(req.min_wall > 0 && req.min_wall <= 20)) bad('min_wall must be above 0 and at most 20 mm.')
  if (req.max_overhang !== undefined && !(req.max_overhang >= 0 && req.max_overhang <= 89)) bad('max_overhang must be 0 to 89 degrees.')
  const minWall = req.min_wall ?? 0.8
  const maxOverhang = req.max_overhang ?? 45
  let { reports, pxToMm } = measure(scene, req)
  const fixed: { id: string; name: string; step: string; thickness_px: number }[] = []
  if (req.fix) {
    const open = reports.filter((x) => x.report.openEdges > 0 && x.id && scene.getObject(x.id))
    if (open.length) {
      // A wall of twice the thinnest that prints, in document pixels.
      const thickness = Math.max(0.5, Math.round(((minWall * 2) / pxToMm) * 100) / 100)
      await editor.bundle('Make printable', async () => {
        for (const x of open) {
          const o = scene.getObject(x.id)!
          await addModifier(scene, o, { kind: 'solidify', thickness })
          fixed.push({ id: x.id, name: x.name, step: 'solidify', thickness_px: thickness })
        }
      })
      ;({ reports, pxToMm } = measure(scene, req))
    }
  }
  const objects = reports.map(({ id, name, report }) => {
    const issues = problems(report, minWall, maxOverhang)
    return {
      id, name, printable: issues.length === 0, issues,
      size_mm: report.size, volume_cm3: report.volume, grams_pla: Math.round(Math.abs(report.volume) * PLA * 10) / 10,
      triangles: report.triangles, closed: report.closed, thinnest_mm: report.thinnest, overhang: report.overhangShare, parts: report.parts
    }
  })
  return {
    printable: objects.every((o) => o.printable),
    size_mm: req.size_mm ?? 100,
    mm_per_px: Math.round(pxToMm * 10000) / 10000,
    objects,
    total: {
      volume_cm3: Math.round(objects.reduce((s, o) => s + Math.abs(o.volume_cm3), 0) * 1000) / 1000,
      grams_pla: Math.round(objects.reduce((s, o) => s + o.grams_pla, 0) * 10) / 10
    },
    ...(fixed.length ? { fixed } : {}),
    note: 'Measured as export_3d { format: "stl" } writes it: z up, standing on the bed. Overlapping objects are joined by the slicer.'
  }
}
