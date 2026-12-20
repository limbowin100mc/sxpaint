import type { ReactNode } from 'react'
import {
  Activity, ArrowUpDown, AudioWaveform, Flame, Heart, Orbit, Rainbow, Rotate3d, RotateCw, Shuffle, Sparkles, Spline, Vibrate, Waves, Wind
} from 'lucide-react'
import { tooltip } from '../ui/kit'
import type { EffectType } from './model'

const ICONS: Record<EffectType, typeof Wind> = {
  drift: Wind,
  wave: Waves,
  float: ArrowUpDown,
  sway: Spline,
  pulse: Heart,
  spin: RotateCw,
  hue: Rainbow,
  flicker: Flame,
  shake: Vibrate,
  shimmer: Sparkles,
  turntable: Rotate3d,
  oscillate: AudioWaveform,
  wiggle: Shuffle,
  orbit: Orbit
}

/**
 * Tooltip props plus a pointer-down handler. (The kit's tooltip props bring
 * their own onPointerDown, which would otherwise replace the caller's.)
 */
export function tipWith<E extends HTMLElement>(
  text: string,
  onPointerDown: (e: React.PointerEvent<E>) => void,
  side: 'top' | 'bottom' = 'top'
): Omit<ReturnType<typeof tooltip>, 'onPointerDown'> & { onPointerDown: (e: React.PointerEvent<E>) => void } {
  const t = tooltip(text, undefined, side)
  return {
    ...t,
    onPointerDown: (e: React.PointerEvent<E>) => {
      t.onPointerDown()
      onPointerDown(e)
    }
  }
}

export function EffectIcon({ type, size = 14 }: { type: EffectType; size?: number }): ReactNode {
  const Icon = ICONS[type] ?? Activity
  return <Icon size={size} aria-hidden />
}
