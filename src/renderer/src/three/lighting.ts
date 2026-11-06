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
}

export const LIGHT_PRESETS: LightPreset[] = [
  { name: 'Studio', skyColor: '#ffffff', groundColor: '#8a8a8a', hemi: 0.7, keyColor: '#ffffff', key: 2.3, elevation: 50, fillColor: '#dfe7ff', fill: 0.6, env: 0.8, exposure: 1 },
  { name: 'Daylight', skyColor: '#cfe6ff', groundColor: '#a08a6a', hemi: 1, keyColor: '#fff3dc', key: 2.7, elevation: 62, fillColor: '#bcd5ff', fill: 0.45, env: 1, exposure: 1 },
  { name: 'Sunset', skyColor: '#ff9d5c', groundColor: '#3b2a5c', hemi: 0.65, keyColor: '#ff8a3d', key: 2.8, elevation: 16, fillColor: '#7d5cff', fill: 0.9, env: 0.55, exposure: 1.05 },
  { name: 'Overcast', skyColor: '#e9edf1', groundColor: '#9aa1a8', hemi: 1.5, keyColor: '#ffffff', key: 0.7, elevation: 72, fillColor: '#ffffff', fill: 0.3, env: 1.2, exposure: 1 },
  { name: 'Night', skyColor: '#3c4c8e', groundColor: '#0a0c18', hemi: 0.4, keyColor: '#a2b8ff', key: 1.3, elevation: 40, fillColor: '#2b3b7c', fill: 0.35, env: 0.25, exposure: 0.95 },
  { name: 'Neon', skyColor: '#2c0a3c', groundColor: '#05030a', hemi: 0.35, keyColor: '#ff3df2', key: 2.6, elevation: 28, fillColor: '#22e6ff', fill: 2.1, env: 0.35, exposure: 1.1 },
  { name: 'Noir', skyColor: '#ffffff', groundColor: '#000000', hemi: 0.08, keyColor: '#ffffff', key: 3.4, elevation: 34, fillColor: '#ffffff', fill: 0.05, env: 0.15, exposure: 1 }
]

export const PRESET_NAMES = LIGHT_PRESETS.map((p) => p.name)

export function presetByName(name: string): LightPreset {
  const n = name.trim().toLowerCase()
  return LIGHT_PRESETS.find((p) => p.name.toLowerCase() === n) ?? LIGHT_PRESETS[0]
}
