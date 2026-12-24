import { ADJUST_MENU, EFFECTS_MENU } from '../engine/filters'
import { THREE_MENU } from '../three'
import { MOTION_MENU } from '../motion'
import { FX_MENU } from '../fx'

export type MenuEntry =
  | string // command id, or '-' for a separator
  | { label: string; submenu: MenuEntry[] }
  | { label: string; recent: true }

export interface MenuDef {
  label: string
  items: MenuEntry[]
}

export const MENUS: MenuDef[] = [
  {
    label: 'File',
    items: [
      'file.new', 'file.open', { label: 'Open recent', recent: true }, '-',
      'file.save', 'file.save-as',
      { label: 'Export as', submenu: ['file.export-png', 'file.export-jpg', 'file.export-webp', 'file.export-bmp'] },
      'motion.export',
      'web.export-sidebar',
      'file.export-web-component',
      '-', 'file.import', '-', 'file.quit'
    ]
  },
  {
    label: 'Edit',
    items: [
      'edit.undo', 'edit.redo', '-', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.paste-layer', 'edit.delete', '-',
      'edit.select-all', 'edit.deselect', 'edit.invert-selection', 'edit.transparent-selection', '-', 'edit.palette'
    ]
  },
  {
    label: 'Image',
    items: [
      'image.crop', 'image.resize', 'image.canvas-size', '-',
      'image.rotate-cw', 'image.rotate-ccw', 'image.rotate-180', 'image.flip-h', 'image.flip-v', '-',
      'image.invert-colors', 'image.remove-background'
    ]
  },
  {
    label: 'Layers',
    items: [
      'layer.new', '3d.new-layer', 'fx.add-generator', 'layer.duplicate', 'layer.delete', '-',
      'layer.move-up', 'layer.move-down', '-', 'layer.merge-down', 'layer.flatten', '-',
      'fx.clip', 'layer.toggle-visible', 'layer.toggle-lock', '-', 'fx.bake-generator'
    ]
  },
  {
    label: 'Photo edit',
    items: ['photo.open', 'photo.segment', '-', 'photo.download-all', 'photo.clear']
  },
  { label: 'Adjust', items: ADJUST_MENU },
  { label: 'Effects', items: [...FX_MENU, '-', ...EFFECTS_MENU] },
  { label: '3D', items: THREE_MENU },
  { label: 'Motion', items: MOTION_MENU },
  {
    label: 'View',
    items: [
      'view.zoom-in', 'view.zoom-out', 'view.actual', 'view.fit', '-',
      'view.rulers', 'view.grid', 'view.pixel-grid', 'view.status-bar', '-',
      { label: 'Theme', submenu: ['view.theme-system', 'view.theme-dark', 'view.theme-light'] },
      'view.fullscreen'
    ]
  },
  { label: 'AI', items: ['ai.connect'] },
  { label: 'Help', items: ['help.shortcuts', 'edit.palette', '-', 'help.about'] }
]
