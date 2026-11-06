import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Box, Copy, Eye, EyeOff, Lock, LockOpen, Merge, Plus, Trash2 } from 'lucide-react'
import { editor } from '../../engine/editor'
import { BLEND_MODES, type BlendMode, type Layer } from '../../engine/layer'
import { runCommand } from '../../engine/commands'
import { useEditor } from '../../hooks/useEditor'
import { IconButton, Select, Slider } from '../kit'

function Thumb({ layer }: { layer: Layer }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  const version = layer.version
  const w = layer.width, h = layer.height
  useEffect(() => {
    const c = ref.current
    if (!c) return
    // Throttle so a long brush stroke doesn't redraw thumbnails every frame.
    const id = window.setTimeout(() => {
      const dpr = window.devicePixelRatio || 1
      const k = Math.min(44 / w, 34 / h)
      c.width = Math.max(1, Math.round(w * k * dpr))
      c.height = Math.max(1, Math.round(h * k * dpr))
      c.style.width = `${Math.round(w * k)}px`
      c.style.height = `${Math.round(h * k)}px`
      const ctx = c.getContext('2d')!
      ctx.imageSmoothingQuality = 'high'
      ctx.clearRect(0, 0, c.width, c.height)
      ctx.drawImage(layer.canvas, 0, 0, c.width, c.height)
    }, 120)
    return () => clearTimeout(id)
  }, [layer, version, w, h])
  return <canvas ref={ref} aria-hidden />
}

function LayerRow({
  layer, index, active, onDragStart, drop, onDragOver, onDrop
}: {
  layer: Layer
  index: number
  active: boolean
  drop: 'above' | 'below' | null
  onDragStart: (index: number) => void
  onDragOver: (index: number, where: 'above' | 'below') => void
  onDrop: () => void
}): ReactNode {
  const [renaming, setRenaming] = useState(false)
  const meta: string[] = []
  if (layer.kind === '3d') meta.push('3D')
  if (layer.blend !== 'source-over') meta.push(BLEND_MODES.find((b) => b.id === layer.blend)?.label ?? '')
  if (layer.opacity < 1) meta.push(`${Math.round(layer.opacity * 100)}%`)

  return (
    <div
      className="layer-row"
      role="option"
      aria-selected={active}
      data-active={active}
      data-hidden={!layer.visible}
      data-drop={drop ?? undefined}
      draggable={!renaming}
      onPointerDown={() => editor.setActiveLayer(layer.id)}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('application/x-sxpaint-layer', layer.id)
        onDragStart(index)
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('application/x-sxpaint-layer')) return
        e.preventDefault()
        const r = e.currentTarget.getBoundingClientRect()
        onDragOver(index, e.clientY < r.top + r.height / 2 ? 'above' : 'below')
      }}
      onDrop={(e) => {
        e.preventDefault()
        onDrop()
      }}
    >
      <IconButton
        small
        label={layer.visible ? 'Hide layer' : 'Show layer'}
        onClick={() => editor.setLayerProps(layer.id, { visible: !layer.visible }, layer.visible ? 'Hide layer' : 'Show layer')}
      >
        {layer.visible ? <Eye size={14} /> : <EyeOff size={14} />}
      </IconButton>
      <div className="layer-row__thumb">
        <Thumb layer={layer} />
      </div>
      <div className="layer-row__name" onDoubleClick={() => setRenaming(true)}>
        {renaming ? (
          <input
            autoFocus
            defaultValue={layer.name}
            aria-label="Layer name"
            onFocus={(e) => e.target.select()}
            onBlur={(e) => {
              const name = e.target.value.trim()
              if (name && name !== layer.name) editor.setLayerProps(layer.id, { name }, 'Rename layer')
              setRenaming(false)
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              if (e.key === 'Escape') setRenaming(false)
            }}
          />
        ) : (
          <>
            <span>{layer.name}</span>
            {meta.length > 0 && <span className="layer-row__meta">{meta.join(', ')}</span>}
          </>
        )}
      </div>
      <span style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        {layer.kind === '3d' && <Box size={13} style={{ color: 'var(--ink-3)' }} aria-hidden />}
        <IconButton
          small
          label={layer.locked ? 'Unlock layer' : 'Lock layer'}
          pressed={layer.locked}
          onClick={() => editor.setLayerProps(layer.id, { locked: !layer.locked }, layer.locked ? 'Unlock layer' : 'Lock layer')}
        >
          {layer.locked ? <Lock size={13} /> : <LockOpen size={13} />}
        </IconButton>
      </span>
    </div>
  )
}

export function LayersPanel(): ReactNode {
  useEditor('layers', 'doc', 'history')
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [dropAt, setDropAt] = useState<{ index: number; where: 'above' | 'below' } | null>(null)
  const active = editor.activeLayer
  // Top of the list is the top of the stack.
  const rows = editor.layers.map((l, i) => ({ l, i })).reverse()

  const finishDrop = (): void => {
    if (dragFrom !== null && dropAt) {
      // "above" in the list means a higher stack index.
      let to = dropAt.where === 'above' ? dropAt.index + 1 : dropAt.index
      if (dragFrom < to) to -= 1
      editor.moveLayer(editor.layers[dragFrom].id, to)
    }
    setDragFrom(null)
    setDropAt(null)
  }

  return (
    <>
      <div
        className="layers"
        role="listbox"
        aria-label="Layers"
        onDragEnd={() => {
          setDragFrom(null)
          setDropAt(null)
        }}
      >
        {rows.map(({ l, i }) => (
          <LayerRow
            key={l.id}
            layer={l}
            index={i}
            active={l === active}
            drop={dropAt?.index === i && dragFrom !== i ? dropAt.where : null}
            onDragStart={setDragFrom}
            onDragOver={(index, where) => setDropAt({ index, where })}
            onDrop={finishDrop}
          />
        ))}
      </div>
      {active && (
        <div className="layer-props">
          <Select<BlendMode>
            label="Blend mode"
            small
            value={active.blend}
            options={BLEND_MODES.map((b) => ({ value: b.id, label: b.label }))}
            onChange={(blend) => editor.setLayerProps(active.id, { blend }, 'Blend mode')}
          />
          <Slider
            label="Opacity"
            value={active.opacity}
            min={0}
            max={1}
            step={0.01}
            scale={100}
            unit="%"
            onChange={(opacity) => editor.setLayerProps(active.id, { opacity }, 'Layer opacity')}
          />
        </div>
      )}
      <div className="panel__footer">
        <IconButton label="New layer" shortcut="Ctrl+Shift+N" onClick={() => runCommand('layer.new')}>
          <Plus size={16} />
        </IconButton>
        <IconButton label="New 3D layer" onClick={() => runCommand('3d.new-layer')}>
          <Box size={16} />
        </IconButton>
        <IconButton label="Duplicate layer" shortcut="Ctrl+J" onClick={() => editor.duplicateLayer()}>
          <Copy size={15} />
        </IconButton>
        <IconButton label="Merge down" shortcut="Ctrl+M" disabled={editor.layers.indexOf(active) <= 0} onClick={() => editor.mergeDown()}>
          <Merge size={15} />
        </IconButton>
        <span style={{ flex: 1 }} />
        <IconButton label="Delete layer" disabled={editor.layers.length <= 1} onClick={() => editor.deleteLayer()}>
          <Trash2 size={15} />
        </IconButton>
      </div>
    </>
  )
}
