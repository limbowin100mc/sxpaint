// Versioned scene data. Every saved 3D layer carries `version`; opening a file
// runs it through migrateScene, one step per version, so files saved by any
// earlier sxpaint open unchanged. Bump SCENE_VERSION and add a step whenever
// the meaning of saved data changes; fields that are only added (optional,
// with a default that matches the old behaviour) need no step of their own.

import { DEFAULT_LIGHTING, type GroupData, type LightData, type ObjectData, type SceneData } from './types'

/** The scene version this build writes. */
export const SCENE_VERSION = 13

/**
 * Version history:
 * 1. The first 3D layers (objects, lighting, view, and later render settings).
 * 2. Objects can be hidden (`visible: false`). Version 1 had no hidden objects,
 *    so its data is valid version 2 as it stands.
 * 3. Groups (`groups`, objects' `parent`), light objects (`lights`), HDRI
 *    surroundings (`lighting.hdri`), locked objects, and a freer camera
 *    (`view.zoom`, `panX`, `panY`, `lens`, `roll`). Version 2 had none of
 *    these, and each defaults to the old behaviour, so the data carries over.
 * 4. Modifier stacks on objects (`modifiers`) and Bézier curves behind doodles
 *    and sweeps (`curve`). Both are new and optional, so version 3 carries over.
 * 5. Physical materials on objects (`material`, with procedural textures) and
 *    the path-traced render (`render.quality: 'path'`, `bounces`, `denoise`).
 *    All new and optional, so version 4 carries over.
 * 6. Imported models: objects of shape 'mesh' name their triangles (`mesh`),
 *    saved with the scene (`meshes`). New and optional, so version 5 carries over.
 * 7. 3D painting: objects carry paint layers (`paint`), whose painted strokes
 *    are pictures saved with the scene (`pictures`). New and optional, so
 *    version 6 carries over.
 * 8. Edit mode and sculpting: models keep their polygon faces (saved with the
 *    mesh), and an object can have multiresolution levels over a cage
 *    (`multires`). New and optional, so version 7 carries over.
 * 9. Animation depth: constraints on objects and groups, shape keys on models,
 *    bones on groups (rigs), skinned objects (`skin`) whose weights are saved
 *    with the scene (`data`). New and optional, so version 8 carries over.
 * 10. Physics: objects and groups carry `physics` (active, passive or animated
 *    bodies, emitters and their copies), the scene its gravity, force fields
 *    and bake range (`physics`), and objects can be scattered over a surface
 *    (a `scatter` modifier). New and optional, so version 9 carries over.
 * 11. Cards: a plane can show a picture (`card`, saved in `pictures`), its
 *    alpha cutting the outline, so 2D layers stand in 3D space. New and
 *    optional, so version 10 carries over.
 * 12. Body tools: models keep the curves they were made from (`loft`), crease
 *    weights and kept normals are saved with a mesh, and a group can be a
 *    hinged panel (`hinge`). New and optional, so version 11 carries over.
 * 13. Geometry nodes: a modifier can be a graph of nodes that makes the shape
 *    (`nodes`), and the scene carries the graphs its objects use (`graphs`).
 *    New and optional, so version 12 carries over.
 */
type Step = (data: SceneData) => SceneData
const STEPS: Record<number, Step> = {
  1: (d) => ({ ...d, version: 2 }),
  2: (d) => ({ ...d, version: 3 }),
  3: (d) => ({ ...d, version: 4 }),
  4: (d) => ({ ...d, version: 5 }),
  5: (d) => ({ ...d, version: 6 }),
  6: (d) => ({ ...d, version: 7 }),
  7: (d) => ({ ...d, version: 8 }),
  8: (d) => ({ ...d, version: 9 }),
  9: (d) => ({ ...d, version: 10 }),
  10: (d) => ({ ...d, version: 11 }),
  11: (d) => ({ ...d, version: 12 }),
  12: (d) => ({ ...d, version: 13 })
}

/** Turns scene data from any version (or a damaged file) into the current version. */
export function migrateScene(raw: unknown): SceneData {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Partial<SceneData>
  let data: SceneData = {
    // Saved assets (meshes, pictures, data) and fields this build doesn't know ride along as they are.
    ...(d as object),
    // Data written before versions were checked counts as version 1.
    version: typeof d.version === 'number' && d.version >= 1 ? Math.floor(d.version) : 1,
    objects: Array.isArray(d.objects) ? (d.objects.filter((o) => o && typeof o === 'object') as ObjectData[]) : [],
    ...(Array.isArray(d.groups) ? { groups: d.groups.filter((g) => g && typeof g === 'object') as GroupData[] } : {}),
    ...(Array.isArray(d.lights) ? { lights: d.lights.filter((l) => l && typeof l === 'object') as LightData[] } : {}),
    lighting: { ...DEFAULT_LIGHTING, ...(d.lighting ?? {}) },
    view: { ...(d.view ?? {}), yaw: d.view?.yaw ?? 0, pitch: d.view?.pitch ?? 0 },
    // Absent in files from before high-quality rendering: those stay on the standard render.
    ...(d.render ? { render: d.render } : {})
  }
  while (data.version < SCENE_VERSION) {
    const step = STEPS[data.version]
    if (!step) throw new Error(`No migration from 3D scene version ${data.version}.`)
    data = step(data)
  }
  // A file from a newer sxpaint keeps its version number, so saving it again
  // doesn't claim it was migrated; fields this build doesn't know are kept as they are.
  return data
}
