// One node of the geometry editor: its outputs, settings and inputs, each with
// the box its value is set in while nothing is plugged in.

import { useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import type { SceneLayer } from '../scene-layer'
import type { NodeReport } from './eval'
import { CurveField, scrub, StopsField, TextBox, ValueField, type Sink } from './Fields'
import { inputsOf, kindOf, KIND_LABELS, NODE_W, outKind, outputsOf, paramHeight, paramsOf, shapeOf, valuesOf, type GeoGraph, type GeoGroup, type GeoNode, type Param, type Socket } from './graph'

interface Props {
  node: GeoNode
  graph: GeoGraph
  level: GeoGroup
  scene: SceneLayer
  /** The object the graph is on, which an object input can't pick. */
  object: string
  linked: Set<string>
  height: number
  report?: NodeReport
  selected: boolean
  shown: boolean
  canShow: boolean
  onDown: (e: ReactPointerEvent) => void
  onInput: (e: ReactPointerEvent, name: string) => void
  onOutput: (e: ReactPointerEvent, name: string) => void
  onLook: () => void
  onOpen: () => void
  onLabel: (label: string) => void
  sink: (key: string, label: string) => Sink
}

const GROUP_BAND: Record<string, string> = {
  Inputs: 'input', 'Groups and loops': 'group', Geometry: 'geometry', Shapes: 'shape', 'Model a mesh': 'geometry', Curves: 'shape', 'Change curves': 'geometry', Points: 'shape', Copies: 'geometry', Text: 'shape',
  'Parts of the geometry': 'input', 'Stored values': 'input', 'Look things up': 'input', Maths: 'maths', 'Vectors and turns': 'maths', Choices: 'maths', Patterns: 'texture', Colours: 'colour', Materials: 'output'
}

export function GeoNodeBox(p: Props): ReactNode {
  const { node, graph, level, report } = p
  const [naming, setNaming] = useState(false)
  const shape = shapeOf(node.type)!, values = valuesOf(node)
  if (node.type === 'reroute') {
    const kind = outKind(node, 'out', graph, level) ?? 'float'
    return (
      <div className={`nodes__dot geo-kind--${kind}${p.selected ? ' is-selected' : ''}`} style={{ left: node.x, top: node.y, width: 16, height: 16 }} data-node-id={node.id} title="Passes on what it is given" onPointerDown={p.onDown}>
        <span className={`nodes__socket nodes__socket--in${p.linked.has(`${node.id}.in`) ? ' is-linked' : ''}`} data-node={node.id} data-input="in" onPointerDown={(e) => p.onInput(e, 'in')} />
        <span className="nodes__socket nodes__socket--out" data-node={node.id} data-output="out" onPointerDown={(e) => p.onOutput(e, 'out')} />
      </div>
    )
  }
  const group = shape.body ? graph.groups?.find((q) => q.id === values.group) : undefined
  // Maths nodes are known by what they do.
  const ops = shape.params.find((q) => q.key === 'op'), opLabel = ops?.options?.find((o) => o[0] === values.op)?.[1]
  const title = node.label ?? (group ? (shape.body === 'group' ? group.name : `${shape.label}: ${group.name}`) : opLabel ?? shape.label)
  const bad = report?.error ? 'error' : report?.warnings?.length ? 'warn' : ''
  return (
    <div
      className={`nodes__node geo-node geo-node--${GROUP_BAND[shape.group] ?? 'maths'}${p.selected ? ' is-selected' : ''}${node.off ? ' is-off' : ''}${p.shown ? ' is-shown' : ''}${bad ? ` is-${bad}` : ''}`}
      style={{ left: node.x, top: node.y, width: NODE_W, height: p.height }}
      data-node-id={node.id}
      onPointerDown={p.onDown}
    >
      <div className="nodes__head" title={report?.error ?? report?.warnings?.join('\n') ?? shape.note} onDoubleClick={() => (shape.body ? p.onOpen() : setNaming(true))}>
        {naming ? (
          <input
            autoFocus
            className="geo-node__name"
            aria-label="Node name"
            defaultValue={node.label ?? ''}
            placeholder={shape.label}
            onBlur={(e) => {
              setNaming(false)
              const t = e.target.value.trim()
              if (t !== (node.label ?? '')) p.onLabel(t)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              if (e.key === 'Escape') setNaming(false)
              e.stopPropagation()
            }}
          />
        ) : (
          <span className="nodes__title">{title}</span>
        )}
        {node.off ? <span className="geo-node__ms">off</span> : report && report.ms >= 1 && <span className="geo-node__ms" title="How long this node took the last time it ran">{Math.round(report.ms)} ms</span>}
        {p.canShow && (
          <button type="button" className="geo-node__eye" aria-pressed={p.shown} aria-label={p.shown ? `Stop showing ${title}` : `Show what ${title} makes`} title={p.shown ? 'Show the result again' : 'Show what this node makes on the canvas (Ctrl+Shift+click)'} onClick={p.onLook}>
            {p.shown ? <Eye size={12} /> : <EyeOff size={12} />}
          </button>
        )}
      </div>
      <div className="geo-node__body">
        {outputsOf(node, graph, level).map((s) => {
          const kind = outKind(node, s.name, graph, level) ?? 'float'
          return (
            <div key={s.name} className="nodes__row geo-row geo-row--out">
              <span className="geo-row__label">{s.label}</span>
              <span className={`nodes__socket geo-socket geo-socket--out geo-kind--${kind}${p.linked.has(`${node.id}>${s.name}`) ? ' is-linked' : ''}`} data-node={node.id} data-output={s.name} title={`${s.label}: ${KIND_LABELS[kind].toLowerCase()}`} onPointerDown={(e) => p.onOutput(e, s.name)} />
            </div>
          )
        })}
        {node.type === 'group_input' && <NewPort side="out" node={node.id} onDown={(e) => p.onOutput(e, '+')} />}
        {shape.body && (
          <div className="nodes__row geo-row">
            <select className="geo-pick" aria-label="Group it runs" value={String(values.group ?? '')} onChange={(e) => p.sink('group', 'group').set(e.target.value)}>
              {!group && <option value="">Pick a group</option>}
              {(graph.groups ?? []).filter((q) => q.id !== level.id).map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
            </select>
            <button type="button" className="geo-node__open" disabled={!group} title="Edit the nodes inside (Tab)" onClick={p.onOpen}>Open</button>
          </div>
        )}
        {paramsOf(node).map((q) => <ParamRow key={q.key} p={q} value={values[q.key]} on={p.sink(q.key, q.label)} />)}
        {inputsOf(node, graph, level).map((s) => <InputRow key={s.name} {...p} s={s} value={values[s.name]} />)}
        {node.type === 'group_output' && <NewPort side="in" node={node.id} />}
      </div>
    </div>
  )
}

/** The empty dot at the end of the graph's inputs and outputs: a wire on it makes one more. */
function NewPort({ side, node, onDown }: { side: 'in' | 'out'; node: string; onDown?: (e: ReactPointerEvent) => void }): ReactNode {
  return (
    <div className={`nodes__row geo-row geo-row--new${side === 'out' ? ' geo-row--out' : ''}`}>
      <span className="geo-row__label">{side === 'out' ? 'New input' : 'New output'}</span>
      <span className={`nodes__socket geo-socket geo-socket--new geo-socket--${side}`} data-node={node} {...(side === 'in' ? { 'data-input': '+' } : { 'data-output': '+' })} title={side === 'out' ? 'Drag to a node to make its input one of the graph’s' : 'Drop a wire here to make another output'} onPointerDown={onDown ?? ((e) => e.stopPropagation())} />
    </div>
  )
}

function InputRow({ node, s, value, linked, scene, object, onInput, sink }: Props & { s: Socket; value: unknown }): ReactNode {
  const kind = kindOf(s, valuesOf(node)), wired = linked.has(`${node.id}.${s.name}`), number = kind === 'float' || kind === 'int'
  const on = sink(s.name, s.label), range = { min: s.min, max: s.max, step: s.step }
  const box = !wired && kind !== 'geometry' && !s.implicit && node.type !== 'group_output'
  return (
    <div className="nodes__row geo-row">
      <span
        className={`nodes__socket geo-socket geo-socket--in geo-kind--${kind}${s.field && kind !== 'geometry' ? ' is-field' : ''}${s.multi ? ' is-multi' : ''}${wired ? ' is-linked' : ''}`}
        data-node={node.id}
        data-input={s.name}
        title={`${s.label}: ${KIND_LABELS[kind].toLowerCase()}${s.multi ? ', any number of wires' : s.field && kind !== 'geometry' ? ', may differ from place to place' : ''}`}
        onPointerDown={(e) => onInput(e, s.name)}
      />
      <span className={`geo-row__label${box && number ? ' nodes__scrub' : ''}`} onPointerDown={box && number ? (e) => scrub(e, Number(value) || 0, { ...range, whole: kind === 'int' }, on) : undefined}>
        {s.label}
        {!wired && s.implicit && <i> {s.implicit === 'id' ? 'own' : `its ${s.implicit}`}</i>}
      </span>
      {box && <ValueField kind={kind} value={value} range={range} label={s.label} on={on} scene={scene} not={object} />}
    </div>
  )
}

function ParamRow({ p, value, on }: { p: Param; value: unknown; on: Sink }): ReactNode {
  if (p.kind === 'curve') return <div className="geo-row geo-row--tall" style={{ height: paramHeight(p) }}><CurveField points={value as [number, number][]} label={p.label} on={on} /></div>
  if (p.kind === 'stops') return <div className="geo-row geo-row--tall" style={{ height: paramHeight(p) }}><StopsField stops={value as { at: number; color: string }[]} label={p.label} on={on} /></div>
  return (
    <div className="nodes__row geo-row">
      {p.kind !== 'select' && <span className={`geo-row__label${p.kind === 'number' ? ' nodes__scrub' : ''}`} onPointerDown={p.kind === 'number' ? (e) => scrub(e, Number(value) || 0, p, on) : undefined}>{p.label}</span>}
      {p.kind === 'select' && (
        <select className="geo-pick" aria-label={p.label} title={p.label} value={String(value)} onChange={(e) => on.set(e.target.value)}>
          {p.options!.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      )}
      {p.kind === 'text' && <TextBox value={String(value ?? '')} label={p.label} onSet={on.set} />}
      {(p.kind === 'number' || p.kind === 'bool' || p.kind === 'color') && <ValueField kind={p.kind === 'number' ? 'float' : p.kind} value={value} range={p} label={p.label} on={on} scene={null as never} />}
    </div>
  )
}
