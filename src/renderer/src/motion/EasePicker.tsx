import { useRef, useState, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { EASES, bezierId, easeLabel, easePath, parseBezier, type EaseGroup, type EaseId } from './easing'
import { commit, setEase } from './motion'

const GROUPS: { id: EaseGroup; label: string }[] = [
  { id: 'Basic', label: 'Easing' },
  { id: 'Back', label: 'Overshoot' },
  { id: 'Spring', label: 'Spring' },
  { id: 'Expressive', label: 'Expressive' }
]

export function EaseGlyph({ ease, size = 18 }: { ease: EaseId; size?: number }): ReactNode {
  return (
    <svg className="ease-glyph" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <path d={easePath(ease, size, size, 2.5)} />
    </svg>
  )
}

/** Drag the two handles of a cubic bezier, like Figma's custom easing. */
function CurveEditor({ value, onChange, onDone }: {
  value: [number, number, number, number]
  onChange: (b: [number, number, number, number]) => void
  onDone: () => void
}): ReactNode {
  const S = 176, PAD = 30
  const inner = S - PAD * 2
  const ref = useRef<SVGSVGElement>(null)
  const toX = (v: number): number => PAD + v * inner
  const toY = (v: number): number => S - PAD - v * inner
  const [b0, b1, b2, b3] = value

  const drag = (which: 0 | 1) => (e: React.PointerEvent) => {
    const svg = ref.current
    if (!svg) return
    ;(e.target as Element).setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent): void => {
      const r = svg.getBoundingClientRect()
      const k = S / r.width
      const x = Math.min(1, Math.max(0, ((ev.clientX - r.left) * k - PAD) / inner))
      const y = Math.min(1.6, Math.max(-0.6, (S - PAD - (ev.clientY - r.top) * k) / inner))
      const r2 = (n: number): number => Math.round(n * 100) / 100
      onChange(which === 0 ? [r2(x), r2(y), b2, b3] : [b0, b1, r2(x), r2(y)])
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      onDone()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <svg ref={ref} className="curve-editor" viewBox={`0 0 ${S} ${S}`} role="img" aria-label={`Custom curve ${value.join(', ')}`}>
      <rect className="curve-editor__box" x={PAD} y={PAD} width={inner} height={inner} />
      <line className="curve-editor__arm" x1={toX(0)} y1={toY(0)} x2={toX(b0)} y2={toY(b1)} />
      <line className="curve-editor__arm" x1={toX(1)} y1={toY(1)} x2={toX(b2)} y2={toY(b3)} />
      <path className="curve-editor__curve" d={`M${toX(0)},${toY(0)} C${toX(b0)},${toY(b1)} ${toX(b2)},${toY(b3)} ${toX(1)},${toY(1)}`} />
      <circle className="curve-editor__handle" cx={toX(b0)} cy={toY(b1)} r={6} onPointerDown={drag(0)} />
      <circle className="curve-editor__handle" cx={toX(b2)} cy={toY(b3)} r={6} onPointerDown={drag(1)} />
    </svg>
  )
}

/** Easing choices for the segment(s) after the given keyframes. */
export function EasePicker({ ids, current, onClose }: { ids: string[]; current: EaseId; onClose: () => void }): ReactNode {
  const [ease, setLocal] = useState(current)
  const bezier = parseBezier(ease)
  const custom = !EASES.some((e) => e.id === ease)
  const pick = (id: EaseId): void => {
    setLocal(id)
    setEase(ids, id)
  }

  return (
    <div className="ease-picker">
      <div className="ease-picker__lists">
        {GROUPS.map((g) => (
          <div key={g.id} className="ease-picker__group" role="group" aria-label={g.label}>
            <div className="ease-picker__heading">{g.label}</div>
            {EASES.filter((e) => e.group === g.id).map((e) => (
              <button key={e.id} type="button" className="ease-picker__item" aria-pressed={e.id === ease} onClick={() => pick(e.id)}>
                <EaseGlyph ease={e.id} />
                <span>{e.label}</span>
                {e.id === ease && <Check size={13} className="ease-picker__check" />}
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="ease-picker__custom">
        <div className="ease-picker__heading">{custom ? 'Custom curve' : 'Curve'}</div>
        <CurveEditor
          value={bezier ?? [0.42, 0, 0.58, 1]}
          onChange={(b) => {
            const id = bezierId(b)
            setLocal(id)
            setEase(ids, id, true)
          }}
          onDone={commit}
        />
        <p className="ease-picker__name">{easeLabel(ease)}</p>
        <button type="button" className="btn btn--ghost" style={{ alignSelf: 'flex-end' }} onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  )
}
