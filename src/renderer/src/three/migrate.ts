// Versioned scene data. Every saved 3D layer carries `version`; opening a file
// runs it through migrateScene, one step per version, so files saved by any
// earlier sxpaint open unchanged. Bump SCENE_VERSION and add a step whenever
// the meaning of saved data changes; fields that are only added (optional,
// with a default that matches the old behaviour) need no step of their own.

import { DEFAULT_LIGHTING, type GroupData, type LightData, type ObjectData, type SceneData } from './types'

/** The scene version this build writes. */
export const SCENE_VERSION = 4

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
 */
type Step = (data: SceneData) => SceneData
const STEPS: Record<number, Step> = {
  1: (d) => ({ ...d, version: 2 }),
  2: (d) => ({ ...d, version: 3 }),
  3: (d) => ({ ...d, version: 4 })
}

/** Turns scene data from any version (or a damaged file) into the current version. */
export function migrateScene(raw: unknown): SceneData {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Partial<SceneData>
  let data: SceneData = {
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
