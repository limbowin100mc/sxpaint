// The inputs and outputs of a graph or group: what they are called, what kind
// they are, where they start and how far their sliders go.

import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { IconButton } from '../../ui/kit'
import type { SceneLayer } from '../scene-layer'
import { editGraph } from './edit'
import { NumberBox, TextBox, ValueField } from './Fields'
import { freeName, KIND_LABELS, KINDS, levelOf, withLevel, ZERO, type GeoGraph, type GeoPort, type Kind } from './graph'

export function Ports({ graph, scope, scene, onChange }: { graph: GeoGraph; scope: string | null; scene: SceneLayer; onChange: (g: GeoGraph, label: string) => void }): ReactNode {
  const level = levelOf(graph, scope)
  const list = (side: 'inputs' | 'outputs'): ReactNode => {
    const ports = level[side], one = side === 'inputs' ? 'input' : 'output'
    const set = (i: number, patch: Partial<GeoPort>): void => onChange(withLevel(graph, scope, { [side]: ports.map((p, k) => (k === i ? drop({ ...p, ...patch }) : p)) }), `Change ${one}`)
    const move = (i: number, by: number): void => {
      const next = [...ports]
      next.splice(i + by, 0, ...next.splice(i, 1))
      onChange(withLevel(graph, scope, { [side]: next }), `Move ${one}`)
    }
    return (
      <>
        <div className="geo-ports__head">
          <span>{side === 'inputs' ? (scope ? 'Inputs' : 'Inputs, shown as sliders on the object') : 'Outputs'}</span>
          <IconButton small label={`Add an ${one}`} onClick={() => onChange(withLevel(graph, scope, { [side]: [...ports, side === 'inputs' ? { name: freeName('Value', ports.map((p) => p.name)), kind: 'float', default: 0, min: 0, max: 100 } : { name: freeName('Geometry', ports.map((p) => p.name)), kind: 'geometry' }] }), `Add ${one}`)}>
            <Plus size={13} />
          </IconButton>
        </div>
        {ports.map((p, i) => {
          const number = p.kind === 'float' || p.kind === 'int'
          return (
            <div key={i} className="geo-port">
              <div className="geo-port__row">
                <TextBox need value={p.name} label={`Name of the ${one}`} onSet={(name) => onChange(editGraph(graph, [{ op: one, ...(scope ? { in: scope } : {}), name: p.name, [one]: { name: freeName(name, ports.filter((q) => q !== p).map((q) => q.name)) } }]), `Rename ${one}`)} />
                <IconButton small label="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={12} /></IconButton>
                <IconButton small label="Move down" disabled={i === ports.length - 1} onClick={() => move(i, 1)}><ArrowDown size={12} /></IconButton>
                <IconButton small label={`Remove ${p.name}`} onClick={() => onChange(withLevel(graph, scope, { [side]: ports.filter((q) => q !== p) }), `Remove ${one}`)}><Trash2 size={12} /></IconButton>
              </div>
              <div className="geo-port__row">
                <select className="geo-pick" aria-label={`Kind of ${p.name}`} value={p.kind} onChange={(e) => {
                  const kind = e.target.value as Kind, n = kind === 'float' || kind === 'int'
                  set(i, { kind, default: ZERO[kind] ?? undefined, ...(n ? {} : { min: undefined, max: undefined, step: undefined }) })
                }}>
                  {KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
                </select>
                {side === 'inputs' && p.kind !== 'geometry' && <ValueField kind={p.kind} value={p.default ?? ZERO[p.kind]} range={p} label={`${p.name} starts at`} scene={scene} on={{ start: () => undefined, to: () => undefined, end: (v) => v !== null && set(i, { default: v }), set: (v) => set(i, { default: v }) }} />}
              </div>
              {side === 'inputs' && number && (
                <div className="geo-port__row geo-port__row--range">
                  <span>From</span>
                  <NumberBox value={p.min ?? 0} range={{ max: p.max }} label={`Least ${p.name}`} onSet={(min) => set(i, { min })} />
                  <span>to</span>
                  <NumberBox value={p.max ?? 100} range={{ min: p.min }} label={`Most ${p.name}`} onSet={(max) => set(i, { max })} />
                </div>
              )}
            </div>
          )
        })}
      </>
    )
  }
  return (
    <aside className="geo-ports" aria-label="Inputs and outputs" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {list('inputs')}
      {list('outputs')}
    </aside>
  )
}

/** Without what is not there. */
const drop = (p: GeoPort): GeoPort => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as unknown as GeoPort
