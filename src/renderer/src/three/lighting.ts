/** The surroundings an object reflects. `room` is the original one; the others are soft studio setups. */
export type EnvKind = 'room' | 'softbox' | 'candy' | 'sunset' | 'night' | 'stage'

export interface LightPreset {
  name: string
  skyColor: string
  groundColor: string
  hemi: number
  keyColor: string
  key: number
  /** Key light elevation toward the viewer, degrees. */
  elevation: number
  fillColor: string
  fill: number
  /** Environment (reflection) strength. */
  env: number
  exposure: number
  /** What the object reflects. Default `room`. */
  envKind?: EnvKind
  /** A light from behind that outlines the object's edge. Default none. */
  rimColor?: string
  rim?: number
  /**
   * How much of the surroundings' light falls on matte surfaces, 0 to 1.
   * Reflections keep their full strength. Lower values let the key light and
   * its shadows shape the object. Default 1.
   */
  envDiffuse?: number
}

export const LIGHT_PRESETS: LightPreset[] = [
  { name: 'Studio', skyColor: '#ffffff', groundColor: '#8a8a8a', hemi: 0.7, keyColor: '#ffffff', key: 2.3, elevation: 50, fillColor: '#dfe7ff', fill: 0.6, env: 0.8, exposure: 1 },
  { name: 'Daylight', skyColor: '#cfe6ff', groundColor: '#a08a6a', hemi: 1, keyColor: '#fff3dc', key: 2.7, elevation: 62, fillColor: '#bcd5ff', fill: 0.45, env: 1, exposure: 1 },
  { name: 'Sunset', skyColor: '#ff9d5c', groundColor: '#3b2a5c', hemi: 0.65, keyColor: '#ff8a3d', key: 2.8, elevation: 16, fillColor: '#7d5cff', fill: 0.9, env: 0.55, exposure: 1.05 },
  { name: 'Overcast', skyColor: '#e9edf1', groundColor: '#9aa1a8', hemi: 1.5, keyColor: '#ffffff', key: 0.7, elevation: 72, fillColor: '#ffffff', fill: 0.3, env: 1.2, exposure: 1 },
  { name: 'Night', skyColor: '#3c4c8e', groundColor: '#0a0c18', hemi: 0.4, keyColor: '#a2b8ff', key: 1.3, elevation: 40, fillColor: '#2b3b7c', fill: 0.35, env: 0.25, exposure: 0.95 },
  { name: 'Neon', skyColor: '#2c0a3c', groundColor: '#05030a', hemi: 0.35, keyColor: '#ff3df2', key: 2.6, elevation: 28, fillColor: '#22e6ff', fill: 2.1, env: 0.35, exposure: 1.1 },
  { name: 'Noir', skyColor: '#ffffff', groundColor: '#000000', hemi: 0.08, keyColor: '#ffffff', key: 3.4, elevation: 34, fillColor: '#ffffff', fill: 0.05, env: 0.15, exposure: 1 },
  // Soft studio setups: big light panels, a rim light, and surroundings that reflect cleanly.
  { name: 'Softbox', skyColor: '#ffffff', groundColor: '#b9bcc6', hemi: 0.5, keyColor: '#fffaf2', key: 2.6, elevation: 46, fillColor: '#e4ebff', fill: 0.5, env: 1, exposure: 1, envKind: 'softbox', rimColor: '#ffffff', rim: 0.7, envDiffuse: 0.32 },
  { name: 'Product', skyColor: '#ffffff', groundColor: '#d6d8de', hemi: 0.7, keyColor: '#ffffff', key: 2.2, elevation: 58, fillColor: '#f1f4ff', fill: 0.8, env: 1.1, exposure: 1.02, envKind: 'softbox', rimColor: '#ffffff', rim: 0.45, envDiffuse: 0.5 },
  { name: 'Candy', skyColor: '#ffeef7', groundColor: '#b9a2ff', hemi: 0.5, keyColor: '#fff3e2', key: 2.5, elevation: 44, fillColor: '#ff9fd2', fill: 0.75, env: 1, exposure: 1.03, envKind: 'candy', rimColor: '#7fdcff', rim: 1.5, envDiffuse: 0.35 },
  { name: 'Golden', skyColor: '#ffd9a8', groundColor: '#6a4a78', hemi: 0.4, keyColor: '#ffcf8f', key: 2.9, elevation: 30, fillColor: '#9fbcff', fill: 0.5, env: 0.9, exposure: 1.03, envKind: 'sunset', rimColor: '#ff9d4d', rim: 1.4, envDiffuse: 0.3 },
  { name: 'Moon', skyColor: '#5a6fc0', groundColor: '#0c1024', hemi: 0.3, keyColor: '#c9d8ff', key: 2, elevation: 42, fillColor: '#3d55b8', fill: 0.5, env: 0.8, exposure: 1, envKind: 'night', rimColor: '#7f9bff', rim: 1.8, envDiffuse: 0.4 },
  { name: 'Stage', skyColor: '#c8d0e8', groundColor: '#05060a', hemi: 0.1, keyColor: '#ffffff', key: 3.2, elevation: 38, fillColor: '#8aa0ff', fill: 0.2, env: 0.8, exposure: 1, envKind: 'stage', rimColor: '#ffffff', rim: 2.6, envDiffuse: 0.25 },
  // No preset lights and no surroundings: only light objects and an HDRI light the scene.
  { name: 'None', skyColor: '#ffffff', groundColor: '#000000', hemi: 0, keyColor: '#ffffff', key: 0, elevation: 45, fillColor: '#ffffff', fill: 0, env: 0, exposure: 1 }
]

export const PRESET_NAMES = LIGHT_PRESETS.map((p) => p.name)

export function presetByName(name: string): LightPreset {
  const n = name.trim().toLowerCase()
  return LIGHT_PRESETS.find((p) => p.name.toLowerCase() === n) ?? LIGHT_PRESETS[0]
}
