// Public entry point of the effects module: live layer effects, looks,
// clipping masks, track mattes, generator layers and fonts.

import {
  FX_LOOKS as P_LOOKS, FX_TYPES as P_TYPES, GENERATOR_TYPES as P_GENS, PARTICLE_STYLES as P_STYLES, ANIM_EASINGS, ANIM_PRESETS
} from '@shared/protocol'
import { registerCommands, type Command } from '../engine/commands'
import { editor } from '../engine/editor'
import type { MenuEntry } from '../app/menus'
import { EASES } from '../motion/easing'
import { PRESETS } from '../motion/presets'
import { ui } from '../state/store'
import * as F from './api'
import { FX_DEFS, FX_LOOKS } from './defs'
import { GEN_DEFS, PARTICLE_PRESETS } from './generators'

/** The MCP server lists these names too; say so loudly in development if they drift. */
function checkLists(): void {
  const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x))
  const pairs: [string, readonly string[], readonly string[]][] = [
    ['effects', P_TYPES, FX_DEFS.map((d) => d.type)],
    ['looks', P_LOOKS, FX_LOOKS.map((l) => l.id)],
    ['generators', P_GENS, GEN_DEFS.map((d) => d.type)],
    ['particle styles', P_STYLES, Object.keys(PARTICLE_PRESETS)],
    ['presets', ANIM_PRESETS, PRESETS.map((p) => p.id)],
    ['easings', ANIM_EASINGS, EASES.map((e) => e.id)]
  ]
  for (const [name, a, b] of pairs) {
    if (!same(a, b)) console.error(`[sxpaint] protocol list of ${name} is out of sync with the app:`, a, b)
  }
}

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

export function registerFx(): void {
  if (registered) return
  registered = true
  F.installFxChannels()
  checkLists()
  const g = 'Live effects'
  const cmds: Command[] = [
    {
      id: 'fx.panel', label: 'Show live effects', group: g,
      run: () => ui().set({ rightTab: 'effects' })
    },
    { id: 'fx.add-generator', label: 'New animated background…', group: 'Layers', run: () => ui().openDialog('add-generator') },
    { id: 'fx.load-font', label: 'Add a font…', group: 'Text', run: () => ui().openDialog('load-font') },
    {
      id: 'fx.clip', label: 'Clip to layer below', shortcut: 'Ctrl+Alt+G', group: 'Layers',
      checked: () => !!editor.activeLayer?.clip,
      enabled: () => editor.layers.indexOf(editor.activeLayer) > 0,
      run: guard(() => F.setClip(editor.activeLayer, !editor.activeLayer.clip))
    },
    {
      id: 'fx.clear', label: 'Remove live effects', group: g,
      enabled: () => !!editor.activeLayer?.fx.length,
      run: () => F.clearFx(editor.activeLayer)
    },
    {
      id: 'fx.bake-generator', label: 'Make animated background 2D', group: 'Layers',
      enabled: () => !!editor.activeLayer?.generator,
      run: () => F.bakeGenerator(editor.activeLayer)
    },
    ...FX_LOOKS.map((l): Command => ({
      id: `fx.look.${l.id}`, label: `${l.label} look`, group: g,
      run: guard(() => {
        F.applyLook(editor.activeLayer, l.id)
        ui().set({ rightTab: 'effects' })
      })
    })),
    ...FX_DEFS.map((d): Command => ({
      id: `fx.add.${d.type}`, label: d.label, group: g,
      run: guard(() => {
        F.addFx(editor.activeLayer, d.type)
        ui().set({ rightTab: 'effects' })
      })
    }))
  ]
  registerCommands(cmds)
}

export const FX_MENU: MenuEntry[] = [
  { label: 'Live effects', submenu: FX_DEFS.map((d) => `fx.add.${d.type}`) },
  { label: 'Looks', submenu: FX_LOOKS.map((l) => `fx.look.${l.id}`) },
  'fx.clear'
]

export { EffectsPanel } from './EffectsPanel'
export { AddGeneratorDialog, LoadFontDialog } from './dialogs'
