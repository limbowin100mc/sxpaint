import { useState, type ReactNode } from 'react'
import { Grid3x3, Hand, X } from 'lucide-react'
import { shapeKey } from '../motion/model'
import * as M from '../motion/motion'
import { IconButton, Select, Slider } from '../ui/kit'
import { threeApi } from './api'
import { editSelection, type MeshOp } from './mesh-edit'
import { meshModes } from './mesh-tool'
import { getMesh } from './mesh-store'
import type { SceneLayer } from './scene-layer'
import { useThreeTool } from './state'
import type { ObjectData } from './types'

/** Shape keys: weights (keyable on the timeline), sculpting into a key, removing. */
function ShapeKeys({ scene, object }: { scene: SceneLayer; object: ObjectData }): ReactNode {
  const mode = useThreeTool((s) => s.mode)
  const sculptKey = useThreeTool((s) => s.sculptKey)
  const set = useThreeTool((s) => s.set)
  M.useMotion((s) => s.time)
  M.useMotion((s) => s.rev)
  const keys = object.shapeKeys ?? []
  if (!keys.length && mode !== 'sculpt') return null
  const layer = scene.layer
  const into = sculptKey && (keys.some((k) => k.name === sculptKey) || sculptKey.startsWith('Key ')) ? sculptKey : ''
  return (
    <>
      <span className="three-section__subtitle">Shape keys</span>
      {keys.map((k) => (
        <div key={k.id} className="three-shapekey">
          <Slider
            block
            label={k.name}
            value={M.valueAt(layer, shapeKey(object.id, k.id))}
            min={0}
            max={1}
            step={0.01}
            scale={100}
            unit="%"
            onChange={(v) => M.setValue(layer, shapeKey(object.id, k.id), v)}
            onCommit={() => M.commit()}
          />
          <IconButton small label={`Remove the ${k.name} shape key`} onClick={() => threeApi.setShapeKeys(object.id, { remove: [k.id] })}>
            <X size={13} />
          </IconButton>
        </div>
      ))}
      {mode === 'sculpt' && (
        <Select
          label="Sculpt into"
          small
          value={into}
          options={[
            { value: '', label: 'Sculpt the model itself' },
            ...keys.map((k) => ({ value: k.name, label: `Sculpt into ${k.name}` })),
            { value: `Key ${keys.length + 1}`, label: 'Sculpt into a new shape key' }
          ]}
          onChange={(v) => set({ sculptKey: v || null })}
        />
      )}
    </>
  )
}

/**
 * Edit mode and sculpting for the selected object: face tools that work on
 * the selection, cleanup (remesh, retopology, decimate) and multiresolution.
 */
export function MeshSection({ scene, object }: { scene: SceneLayer; object: ObjectData }): ReactNode {
  const mode = useThreeTool((s) => s.mode)
  const set = useThreeTool((s) => s.set)
  useThreeTool((s) => s.version)
  const amount = useThreeTool((s) => s.editAmount)
  const setAmount = (editAmount: number): void => set({ editAmount })
  const [faces, setFaces] = useState(2000)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState('')

  const sel = editSelection(object)
  const picked = sel.faces.size || sel.verts.size
  const asset = object.shape === 'mesh' && object.mesh ? getMesh(object.mesh) : undefined
  const poly = asset?.poly
  const levels = object.multires?.levels ?? 0

  const run = (what: string, ops: MeshOp[], label: string): void => {
    if (busy) return
    setBusy(what)
    setNote('')
    // Let the busy note paint before heavy work (remesh) starts.
    window.setTimeout(() => {
      void meshModes.run(scene, object.id, ops, label).finally(() => {
        setBusy('')
        useThreeTool.getState().bump()
      })
    }, 16)
  }
  const onSel = (ops: MeshOp[], label: string): void => {
    if (!picked) {
      setNote('Pick faces or points first: switch to Edit and click the model.')
      return
    }
    run('Working…', ops, label)
  }

  return (
    <div className="three-paint">
      <span className="three-section__subtitle">Mesh</span>
      <span className="three-note">
        {poly ? `${poly.counts.length.toLocaleString()} faces, ${(poly.pos.length / 3).toLocaleString()} points` : 'Edit faces or sculpt to turn this shape into an editable model.'}
        {levels ? ` · multires level ${levels}` : ''}
      </span>
      <div className="three-row-buttons">
        <button type="button" className="three-toggle" aria-pressed={mode === 'edit'} onClick={() => set({ mode: mode === 'edit' ? 'select' : 'edit' })}>
          <Grid3x3 size={15} />
          Edit faces
        </button>
        <button type="button" className="three-toggle" aria-pressed={mode === 'sculpt'} onClick={() => set({ mode: mode === 'sculpt' ? 'select' : 'sculpt' })}>
          <Hand size={15} />
          Sculpt
        </button>
      </div>
      {mode === 'edit' && (
        <>
          <span className="three-note">{picked ? `${sel.faces.size} ${sel.faces.size === 1 ? 'face' : 'faces'}, ${sel.verts.size} ${sel.verts.size === 1 ? 'point' : 'points'} picked` : 'Nothing picked.'}</span>
          <div className="three-row-buttons three-row-buttons--wrap">
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Selecting…', [{ op: 'select', all: true }], 'Select all')}>All</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Selecting…', [{ op: 'select', none: true }], 'Select none')}>None</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'select', grow: 1 }], 'Grow selection')}>Grow</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'select', shrink: 1 }], 'Shrink selection')}>Shrink</button>
          </div>
          <Slider label="Amount" value={amount} min={1} max={300} curve unit=" px" onChange={setAmount} />
          <div className="three-row-buttons three-row-buttons--wrap">
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'extrude', distance: amount }], 'Extrude')}>Extrude</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'inset', thickness: amount }], 'Inset')}>Inset</button>
            <button type="button" className="btn" disabled={!!busy} title="Round the picked edges (Ctrl+B); Shift-click for a flat chamfer" onClick={(e) => onSel([{ op: 'bevel', width: amount, segments: e.shiftKey ? 1 : 3 }], 'Bevel')}>Bevel</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'move', along: 'normal', distance: amount }], 'Push out')}>Push out</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'move', along: 'normal', distance: -amount }], 'Push in')}>Push in</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'bridge' }], 'Bridge')}>Bridge</button>
            <button type="button" className="btn" disabled={!!busy} title="Keep the picked edges sharp when the model is smoothed or subdivided; Shift-click to let them go" onClick={(e) => onSel([{ op: 'crease', weight: e.shiftKey ? 0 : 1 }], e.shiftKey ? 'Remove crease' : 'Crease')}>Crease</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'merge' }], 'Merge')}>Merge</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onSel([{ op: 'delete' }], 'Delete faces')}>Delete</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Filling…', [{ op: 'fill' }], 'Fill holes')}>Fill holes</button>
          </div>
          <div className="three-row-buttons three-row-buttons--wrap">
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Cutting…', [{ op: 'loop_cut' }], 'Loop cut')}>Loop cut</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Subdividing…', [{ op: 'subdivide', levels: 1 }], 'Subdivide')}>Subdivide</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Smoothing…', [{ op: 'smooth', iterations: 4 }], 'Smooth')}>Smooth</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Mirroring…', [{ op: 'symmetrize', axis: 'x' }], 'Symmetrize')}>Symmetrize</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Shading…', [{ op: 'shade', smooth: true }], 'Shade smooth')}>Smooth shade</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => run('Shading…', [{ op: 'shade', smooth: false }], 'Shade flat')}>Flat shade</button>
          </div>
        </>
      )}
      <ShapeKeys scene={scene} object={object} />
      <span className="three-section__subtitle">Cleanup</span>
      <Slider label="Faces" value={faces} min={200} max={40000} step={100} curve onChange={setFaces} />
      <div className="three-row-buttons three-row-buttons--wrap">
        <button type="button" className="btn" disabled={!!busy || levels > 0} title="A clean, even quad skin of about this many faces" onClick={() => run('Retopologising…', [{ op: 'retopo', faces }], 'Retopology')}>
          Retopology
        </button>
        <button type="button" className="btn" disabled={!!busy || levels > 0} title="Rebuild the surface from voxels: closes holes and joins overlapping parts" onClick={() => run('Remeshing…', [{ op: 'remesh', faces }], 'Voxel remesh')}>
          Remesh
        </button>
        <button type="button" className="btn" disabled={!!busy || levels > 0} onClick={() => run('Decimating…', [{ op: 'decimate', faces }], 'Decimate')}>
          Decimate
        </button>
      </div>
      <span className="three-section__subtitle">Multires</span>
      <div className="three-row-buttons three-row-buttons--wrap">
        <button type="button" className="btn" disabled={!!busy || levels >= 5} onClick={() => run('Subdividing…', [{ op: 'multires', levels: levels + 1 }], 'Multires level up')}>
          Level up
        </button>
        <button type="button" className="btn" disabled={!!busy || !levels} onClick={() => run('Working…', [{ op: 'multires', levels: levels - 1 }], 'Multires level down')}>
          Level down
        </button>
        <button type="button" className="btn" disabled={!!busy || !levels} onClick={() => run('Applying…', [{ op: 'apply_multires' }], 'Apply multires')}>
          Apply
        </button>
      </div>
      {(busy || note) && <span className="three-note" aria-live="polite">{busy || note}</span>}
    </div>
  )
}
