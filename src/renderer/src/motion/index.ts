// Public entry point of the Motion module (animation timeline).

import { registerCommands, type Command } from '../engine/commands'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import type { MenuEntry } from '../app/menus'
import { EFFECTS } from './model'
import * as M from './motion'
import { PRESETS } from './presets'

const isOpen = (): boolean => M.useMotion.getState().open

function guard(fn: () => void): () => void {
  return () => {
    try {
      fn()
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  }
}

let registered = false

export function registerMotion(): void {
  if (registered) return
  registered = true
  M.installMotion()
  const g = 'Motion'
  const cmds: Command[] = [
    { id: 'motion.toggle', label: 'Motion timeline', shortcut: 'Ctrl+Shift+M', group: g, run: M.toggleMotion, checked: isOpen },
    { id: 'motion.play', label: 'Play or pause', shortcut: 'Shift+Space', group: g, run: M.togglePlay, checked: () => M.useMotion.getState().playing },
    { id: 'motion.start', label: 'Go to start', shortcut: 'Home', group: g, run: () => { M.pause(); M.setTime(0) }, enabled: isOpen },
    { id: 'motion.end', label: 'Go to end', shortcut: 'End', group: g, run: () => { M.pause(); M.setTime(editor.motion.duration) }, enabled: isOpen },
    { id: 'motion.prev-frame', label: 'Previous frame', shortcut: ',', group: g, run: () => M.stepFrame(-1), enabled: isOpen },
    { id: 'motion.next-frame', label: 'Next frame', shortcut: '.', group: g, run: () => M.stepFrame(1), enabled: isOpen },
    { id: 'motion.prev-key', label: 'Previous keyframe', shortcut: 'Alt+,', group: g, run: () => M.jumpKey(-1), enabled: isOpen },
    { id: 'motion.next-key', label: 'Next keyframe', shortcut: 'Alt+.', group: g, run: () => M.jumpKey(1), enabled: isOpen },
    {
      id: 'motion.autokey', label: 'Auto-key', group: g,
      run: () => {
        M.useMotion.setState((s) => ({ autoKey: !s.autoKey }))
      },
      checked: () => M.useMotion.getState().autoKey
    },
    {
      id: 'motion.loop', label: 'Loop playback', group: g,
      run: () => {
        M.setDoc({ loop: !editor.motion.loop }, editor.motion.loop ? 'Play once' : 'Loop playback')
        M.commit()
      },
      checked: () => editor.motion.loop
    },
    {
      id: 'motion.delete-keys', label: 'Delete selected keyframes', group: g,
      run: () => M.deleteKeys(), enabled: () => M.useMotion.getState().selected.length > 0
    },
    {
      id: 'motion.clear-layer', label: 'Clear layer animation', group: g,
      run: () => M.clearLayer(editor.activeLayer), enabled: () => !!editor.activeLayer?.motion
    },
    { id: 'motion.export', label: 'Export animation…', group: g, run: () => ui().openDialog('export-motion') },
    ...PRESETS.map((p): Command => ({
      id: `motion.preset.${p.id}`,
      label: p.label,
      group: 'Animate layer',
      run: guard(() => {
        M.openMotion()
        M.applyPreset(editor.activeLayer, p.id)
      })
    })),
    ...EFFECTS.map((e): Command => ({
      id: `motion.add-loop.${e.type}`,
      label: `${e.label} loop`,
      group: 'Add loop',
      enabled: () => !e.only3d || editor.activeLayer?.kind === '3d',
      run: guard(() => {
        M.openMotion()
        M.addEffect(editor.activeLayer, e.type)
      })
    }))
  ]
  registerCommands(cmds)
}

export const MOTION_MENU: MenuEntry[] = [
  'motion.toggle', 'motion.play', '-',
  'motion.start', 'motion.end', 'motion.prev-key', 'motion.next-key', '-',
  { label: 'Animate layer', submenu: PRESETS.map((p, i, a) => [...(i > 0 && a[i - 1].group !== p.group ? ['-'] : []), `motion.preset.${p.id}`]).flat() },
  { label: 'Add loop', submenu: EFFECTS.map((e) => `motion.add-loop.${e.type}`) },
  'motion.clear-layer', '-',
  'motion.autokey', 'motion.loop', '-',
  'motion.export'
]

export { Timeline } from './Timeline'
export { MotionPanel } from './MotionPanel'
export { ExportMotionDialog } from './ExportDialog'
export { useMotion } from './motion'
