import { useEffect, useReducer, type ReactNode } from 'react'
import { Segmented } from '../ui/kit'
import { ui } from '../state/store'
import { getPower, onPower, setPower, type PowerMode } from './resources'

const MODES: { value: PowerMode; label: string; note: string }[] = [
  { value: 'gentle', label: 'Gentle', note: 'Other programs come first. Renders take longer.' },
  { value: 'balanced', label: 'Balanced', note: 'The computer stays smooth while sxpaint works.' },
  { value: 'full', label: 'Full', note: 'Fastest. Other programs may stutter during renders.' }
]

const amount = (mb: number): string => (mb < 100 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`)

/** How much of the computer 3D work may use. It belongs to the app, not the picture, so it is no undo step. */
export function PowerControl(): ReactNode {
  const [, tick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => onPower(tick), [])
  const { mode, limits, usedMB } = getPower()
  return (
    <>
      <div className="field">
        <span className="field__label">Power</span>
        <Segmented<PowerMode>
          ariaLabel="Power"
          value={mode}
          options={MODES.map(({ value, label }) => ({ value, label }))}
          onChange={(next) => void setPower(next).catch((e: Error) => ui().toast(e.message))}
        />
      </div>
      <span className="three-note" aria-live="polite">
        {MODES.find((m) => m.value === mode)?.note} {amount(usedMB)} of {amount(limits.videoMB)} video memory in use.
      </span>
    </>
  )
}
