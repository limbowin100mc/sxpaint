import { useRef, useState, type ReactNode } from 'react'
import { Select, Slider } from '../ui/kit'
import { ui } from '../state/store'
import { clothCall, CLOTH_PRESETS, type ClothPreset } from './cloth'
import { smokeCall, SMOKE_PRESETS, type SmokePreset } from './smoke'
import { physicsCall, PHYSICS_PRESETS, type BodyInput, type PhysicsPreset, type SimulateRequest } from './physics'
import type { SceneLayer } from './scene-layer'
import { useThreeTool } from './state'
import type { PhysicsData, PhysicsKind, PhysicsShape } from './types'

const KIND_OPTIONS: { value: PhysicsKind | ''; label: string }[] = [
  { value: '', label: 'None' },
  { value: 'active', label: 'Falls and collides' },
  { value: 'passive', label: 'Stays put (others hit it)' },
  { value: 'animated', label: 'Follows its keyframes' }
]

const SHAPE_OPTIONS: { value: PhysicsShape; label: string }[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'box', label: 'Box' },
  { value: 'sphere', label: 'Ball' },
  { value: 'cylinder', label: 'Cylinder' },
  { value: 'hull', label: 'Outer hull' },
  { value: 'mesh', label: 'True surface' }
]

const PRESET_LABELS: Record<PhysicsPreset, string> = {
  'coins-pour': 'Coins pour onto a table',
  'drop-and-bounce': 'Drop and bounce (selection)',
  'confetti-burst': 'Confetti burst',
  snow: 'Snow (3D)',
  rain: 'Rain (3D)',
  sparks: 'Sparks (3D)',
  embers: 'Embers (3D)',
  confetti: 'Falling confetti (3D)',
  bubbles: 'Bubbles (3D)',
  petals: 'Petals (3D)'
}

let busy = false

async function run(req: SimulateRequest, what: string): Promise<void> {
  if (busy) return
  busy = true
  useThreeTool.getState().bump()
  try {
    const out = await physicsCall(req)
    if (out.baked) ui().toast(`${what}: ${(out.bodies as { active: number }).active} bodies over ${out.frames} frames in ${out.sim_ms} ms`)
    else if (out.cleared) ui().toast('Simulation cleared')
  } catch (e) {
    ui().toast((e as Error).message, 'error')
  } finally {
    busy = false
    useThreeTool.getState().bump()
  }
}

const CLOTH_LABELS: Record<ClothPreset, string> = {
  flag: 'Flag in the wind',
  drape: 'Drape over what is below',
  curtain: 'Curtain from the top edge',
  balloon: 'Balloon (inflated soft body)',
  jelly: 'Jelly (wobbling soft body)'
}

const SMOKE_LABELS: Record<SmokePreset, string> = {
  smoke: 'Smoke plume',
  steam: 'Steam',
  fire: 'Fire',
  candle: 'Candle flame',
  campfire: 'Campfire (flames and smoke)',
  explosion: 'Explosion'
}

async function runSmoke(object: string, preset: SmokePreset | null): Promise<void> {
  try {
    const out = preset ? await smokeCall({ object, preset }) : await smokeCall({ object, clear: true })
    if (out.preset) ui().toast(`${SMOKE_LABELS[preset!]}: ${(out.grid as number[] | undefined)?.join(' × ') ?? 'set'}${out.sim_ms !== undefined ? `, ${out.sim_ms} ms to the end` : ''}`)
    else if (out.cleared) ui().toast('Smoke removed')
  } catch (e) {
    ui().toast((e as Error).message, 'error')
  } finally {
    useThreeTool.getState().bump()
  }
}

async function runCloth(object: string, preset: ClothPreset | null): Promise<void> {
  if (busy) return
  busy = true
  useThreeTool.getState().bump()
  try {
    const out = preset ? await clothCall({ object, preset }) : await clothCall({ object, clear: true })
    if (out.frames) ui().toast(`${CLOTH_LABELS[preset!]}: ${out.points} points over ${out.frames} frames in ${out.sim_ms} ms`)
    else if (out.cleared) ui().toast('Cloth motion cleared')
  } catch (e) {
    ui().toast((e as Error).message, 'error')
  } finally {
    busy = false
    useThreeTool.getState().bump()
  }
}

/** Physics for the selected object or group, and the layer's simulation. */
export function PhysicsSection({ scene, owner, physics }: { scene: SceneLayer; owner: string; physics: PhysicsData | undefined }): ReactNode {
  useThreeTool((s) => s.version)
  const [bounce, setBounce] = useState(physics?.bounce ?? 0.2)
  const [friction, setFriction] = useState(physics?.friction ?? 0.5)
  const [density, setDensity] = useState(physics?.density ?? 1)
  const latest = useRef({ bounce, friction, density })
  latest.current = { bounce, friction, density }
  const set = (patch: Omit<BodyInput, 'id'>): void => void run({ bodies: [{ id: owner, ...patch }], bake: false, layer: scene.layer.id }, 'Physics')
  const copy = !!physics?.copyOf
  const hasBodies = [...scene.objects, ...scene.groups].some((n) => n.physics)
  return (
    <div className="three-paint">
      <span className="three-section__subtitle">Physics</span>
      {copy ? (
        <span className="three-note">Thrown in by an emitter: change the template, then simulate again.</span>
      ) : (
        <Select
          label="Physics"
          small
          value={physics?.kind ?? ''}
          options={KIND_OPTIONS}
          onChange={(v) => (v ? set({ kind: v as PhysicsKind }) : set({ remove: true }))}
        />
      )}
      {physics && !copy && physics.kind !== 'animated' && (
        <>
          <Select label="Collision shape" small value={physics.shape ?? 'auto'} options={SHAPE_OPTIONS} onChange={(shape) => set({ shape: shape as PhysicsShape })} />
          <Slider block label="Bounce" value={bounce} min={0} max={1} step={0.01} scale={100} unit="%" onChange={setBounce} onCommit={() => set({ bounce: latest.current.bounce })} />
          <Slider block label="Grip" value={friction} min={0} max={2} step={0.01} scale={100} unit="%" onChange={setFriction} onCommit={() => set({ friction: latest.current.friction })} />
          {physics.kind === 'active' && (
            <Slider block label="Weight (kg per litre)" value={density} min={0.05} max={20} step={0.05} curve onChange={setDensity} onCommit={() => set({ density: latest.current.density })} />
          )}
        </>
      )}
      <div className="three-row-buttons">
        <button type="button" className="btn" disabled={busy || !hasBodies} onClick={() => void run({ layer: scene.layer.id }, 'Simulated')}>
          {busy ? 'Simulating…' : 'Simulate'}
        </button>
        <button type="button" className="btn" disabled={busy || !hasBodies} onClick={() => void run({ clear: true, layer: scene.layer.id }, 'Cleared')}>
          Clear
        </button>
      </div>
      <Select
        label="Physics preset"
        small
        value={'' as string}
        options={[{ value: '', label: 'Run a preset…' }, ...PHYSICS_PRESETS.map((p) => ({ value: p, label: PRESET_LABELS[p] }))]}
        onChange={(v) => {
          if (!v) return
          const preset = v as PhysicsPreset
          void run({ preset, ...(preset === 'drop-and-bounce' ? { objects: [owner] } : {}) }, PRESET_LABELS[preset])
        }}
      />
      {scene.getObject(owner) && !copy && (
        <>
          <Select
            label="Cloth or soft body"
            small
            value={'' as string}
            options={[{ value: '', label: busy ? 'Simulating…' : 'Make it cloth…' }, ...CLOTH_PRESETS.map((p) => ({ value: p, label: CLOTH_LABELS[p] }))]}
            onChange={(v) => v && void runCloth(owner, v as ClothPreset)}
          />
          {scene.getObject(owner)?.pointCache && (
            <div className="three-row-buttons">
              <button type="button" className="btn" disabled={busy} onClick={() => void runCloth(owner, null)}>
                Clear cloth motion
              </button>
            </div>
          )}
          <Select
            label="Smoke or fire"
            small
            value={(scene.getObject(owner)?.smoke?.preset ?? '') as string}
            options={[{ value: '', label: 'Give off smoke…' }, ...SMOKE_PRESETS.map((p) => ({ value: p, label: SMOKE_LABELS[p] }))]}
            onChange={(v) => v && void runSmoke(owner, v as SmokePreset)}
          />
          {scene.getObject(owner)?.smoke && (
            <div className="three-row-buttons">
              <button type="button" className="btn" onClick={() => void runSmoke(owner, null)}>
                Remove smoke
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
