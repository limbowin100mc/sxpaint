// Where the selected thing is, how it is turned and how big it is, on the
// space's own axes: X to the right, Y away, Z up from the floor.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { commitSceneEdit, selectedNodeId, useThreeTool, activeScene } from '../state'
import type { SceneLayer } from '../scene-layer'
import { liveSpace } from './engine'
import { fromSpace, toSpace, turnFromSpace, turnToSpace, type SpaceAxis } from './move'

const DEG = Math.PI / 180

/** A number to type, or to change by dragging across it. */
function NumberBox({ label, axis, value, step, unit = '', onChange, onDone }: {
  label: string; axis?: SpaceAxis; value: number; step: number; unit?: string; onChange: (v: number) => void; onDone: () => void
}): ReactNode {
  const [text, setText] = useState<string | null>(null)
  const drag = useRef<{ x: number; from: number; moved: boolean } | null>(null)
  const shown = `${Number(value.toFixed(Math.abs(value) < 1 ? 3 : 2))}${unit}`
  const done = (): void => {
    const n = Number((text ?? '').replace(unit, '').replace(',', '.'))
    if (text !== null && text.trim() && Number.isFinite(n)) {
      onChange(n)
      onDone()
    }
    setText(null)
  }
  return (
    <label className="space-num" data-axis={axis}>
      <span>{label}</span>
      <input
        value={text ?? shown}
        aria-label={label}
        spellCheck={false}
        readOnly={text === null}
        onPointerDown={(e) => {
          if (text !== null) return
          drag.current = { x: e.clientX, from: value, moved: false }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) return
          const dx = e.clientX - d.x
          if (!d.moved && Math.abs(dx) < 3) return
          d.moved = true
          onChange(d.from + dx * step * (e.shiftKey ? 0.1 : 1))
        }}
        onPointerUp={(e) => {
          const d = drag.current
          drag.current = null
          if (d?.moved) {
            onDone()
            e.currentTarget.blur()
          } else if (d) {
            setText(String(Number(value.toFixed(3))))
            const el = e.currentTarget
            requestAnimationFrame(() => el.select())
          }
        }}
        onChange={(e) => setText(e.target.value)}
        onBlur={done}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          else if (e.key === 'Escape') {
            setText(null)
            e.stopPropagation()
            requestAnimationFrame(() => (document.activeElement as HTMLElement | null)?.blur())
          }
        }}
      />
    </label>
  )
}

interface PlaceNow {
  pivot: Vector3
  world: Matrix4 | null
  /** On the space's axes. */
  at: Vector3
  turn: Euler | null
  size: { x: number; y: number; z: number } | null
  scale: number | null
}

function placeOf(s: SceneLayer, id: string, floor: number): PlaceNow | null {
  const light = s.getLight(id), p = light ? light.position : s.pivotInScene(id)
  if (!p) return null
  const pivot = s.docToWorld(p.x, p.y, p.z), at = toSpace(pivot)
  at.z -= floor
  if (light) return { pivot, world: null, at, turn: null, size: null, scale: null }
  const world = s.nodeMatrix(id), q = new Quaternion()
  world?.decompose(new Vector3(), q, new Vector3())
  const o = s.getObject(id), g = s.getGroup(id)
  return { pivot, world, at, turn: new Euler().setFromQuaternion(turnToSpace(q), 'ZYX'), size: o ? { x: o.size.w, y: o.size.d, z: o.size.h } : null, scale: g?.scale ?? null }
}

export function Place(): ReactNode {
  useThreeTool((s) => s.version)
  useThreeTool((s) => s.selectedId)
  const scene = activeScene(), id = selectedNodeId()
  const before = useRef<{ scene: SceneLayer; snap: string } | null>(null)
  const done = (): void => {
    const b = before.current
    before.current = null
    if (b) commitSceneEdit(b.scene, 'Place 3D object', b.snap)
  }
  useEffect(() => done, [scene, id])
  if (!scene || !id) return null
  const floor = liveSpace()?.floor ?? 0, now = placeOf(scene, id, floor)
  if (!now) return null
  const edit = (fn: () => void): void => {
    before.current ??= { scene, snap: scene.snapshot() }
    fn()
    useThreeTool.getState().bump()
  }
  const move = (axis: SpaceAxis, v: number): void => edit(() => {
    const n = placeOf(scene, id, floor)
    if (!n) return
    const d = new Vector3()
    d[axis] = v - n.at[axis]
    const w = fromSpace(d)
    if (!n.world) scene.setNodeTransform(id, { position: scene.worldToDocPoint(n.pivot.add(w)) })
    else scene.placeNode(id, new Matrix4().makeTranslation(w.x, w.y, w.z).multiply(n.world))
  })
  const turn = (axis: SpaceAxis, deg: number): void => edit(() => {
    const n = placeOf(scene, id, floor)
    if (!n?.world || !n.turn) return
    const was = turnFromSpace(new Quaternion().setFromEuler(n.turn))
    n.turn[axis] = deg * DEG
    const by = turnFromSpace(new Quaternion().setFromEuler(n.turn)).multiply(was.invert()), p = n.pivot
    scene.placeNode(id, new Matrix4().makeTranslation(p.x, p.y, p.z).multiply(new Matrix4().makeRotationFromQuaternion(by)).multiply(new Matrix4().makeTranslation(-p.x, -p.y, -p.z)).multiply(n.world))
  })
  const grow = (axis: SpaceAxis, v: number): void => edit(() => {
    const o = scene.getObject(id)
    if (o) scene.setNodeTransform(id, { size: { ...o.size, [axis === 'x' ? 'w' : axis === 'y' ? 'd' : 'h']: Math.max(0.5, v) } })
  })
  const step = Math.max(0.01, (liveSpace()?.fly.dist ?? 500) / 900)
  const axes: SpaceAxis[] = ['x', 'y', 'z']
  return (
    <div className="three-section space-place">
      <span className="three-section__subtitle">Position</span>
      {axes.map((a) => <NumberBox key={a} label={a.toUpperCase()} axis={a} value={now.at[a]} step={step} unit=" px" onChange={(v) => move(a, v)} onDone={done} />)}
      {now.turn && <span className="three-section__subtitle">Turn</span>}
      {now.turn && axes.map((a) => <NumberBox key={a} label={a.toUpperCase()} axis={a} value={now.turn![a] / DEG} step={0.5} unit="°" onChange={(v) => turn(a, v)} onDone={done} />)}
      {(now.size || now.scale !== null) && <span className="three-section__subtitle">Size</span>}
      {now.size && axes.map((a) => <NumberBox key={a} label={a.toUpperCase()} axis={a} value={now.size![a]} step={step} unit=" px" onChange={(v) => grow(a, v)} onDone={done} />)}
      {now.scale !== null && <NumberBox label="Scale" value={now.scale} step={0.01} onChange={(v) => edit(() => scene.setNodeTransform(id, { size: { w: Math.max(0.001, v), h: 1, d: 1 } }))} onDone={done} />}
    </div>
  )
}
