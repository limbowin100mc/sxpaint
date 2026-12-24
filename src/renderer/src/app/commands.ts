import { registerCommands, type Command } from '../engine/commands'
import { editor } from '../engine/editor'
import {
  copyToClipboard, importAsFloating, openPath, openWithDialog, pasteFromClipboard, save, saveAs, type ExportFormat
} from '../engine/io'
import { cropTool } from '../engine/tools'
import { ui, useUi, type SelectMode, type ToolId } from '../state/store'
import { confirmDiscard } from './session'
import { analyzeDocument, clearSegments, downloadAllSegments, openPhotoWithDialog, usePhoto } from '../photo/segments'
import { importModelFile, isModelFile } from '../three/ModelSection'
import { exportWebComponent } from '../web/component'

/** The whole document as a web component (video, poster, React and a custom element) in a folder the user picks. */
async function exportComponentWithDialog(): Promise<void> {
  const api = window.sxpaint
  const folder = await api?.pickFolder('Choose a folder for the web component')
  if (!folder) return
  try {
    ui().toast('Exporting the web component…', 'info')
    const out = await exportWebComponent({ folder }, () => editor.activeLayer)
    ui().toast(`Exported ${String(out.component)} (${(out.files as unknown[]).length} files). Open index.html to preview it.`, 'info')
  } catch (err) {
    ui().toast((err as Error).message, 'error')
  }
}

const hasSelection = (): boolean => !!editor.selection || !!editor.floating
const paintable = (): boolean => editor.canPaint(editor.activeLayer, true)

function tool(id: ToolId, label: string, shortcut: string, extra?: () => void): Command {
  return {
    id: `tool.${id}`,
    label,
    shortcut,
    group: 'Tools',
    run: () => {
      extra?.()
      editor.setTool(id)
    },
    checked: () => ui().tool === id
  }
}

function selectMode(mode: SelectMode, label: string, shortcut: string): Command {
  return {
    id: `tool.select-${mode}`,
    label,
    shortcut,
    group: 'Tools',
    run: () => {
      ui().setOption('select', { mode })
      editor.setTool('select')
    },
    checked: () => ui().tool === 'select' && ui().options.select.mode === mode
  }
}

/** Adjusts the size setting of whichever tool is active. */
function nudgeSize(dir: 1 | -1): void {
  const s = ui()
  const step = (v: number): number => {
    const k = v < 10 ? 1 : v < 50 ? 2 : v < 100 ? 5 : 10
    return Math.max(1, Math.min(500, v + dir * k))
  }
  switch (s.tool) {
    case 'brush':
      s.setOption('brush', { size: step(s.options.brush.size) })
      break
    case 'pencil':
      s.setOption('pencil', { size: Math.max(1, Math.min(64, s.options.pencil.size + dir)) })
      break
    case 'eraser':
      s.setOption('eraser', { size: step(s.options.eraser.size) })
      break
    case 'shape':
      s.setOption('shape', { strokeWidth: Math.max(1, Math.min(100, s.options.shape.strokeWidth + dir)) })
      break
    case 'text':
      s.setOption('text', { size: step(s.options.text.size) })
      break
  }
  editor.invalidateOverlay()
}

function exportAs(format: ExportFormat, label: string): Command {
  return { id: `file.export-${format}`, label, group: 'File', run: () => void saveAs(format) }
}

function setTheme(theme: 'system' | 'dark' | 'light', label: string): Command {
  return { id: `view.theme-${theme}`, label, group: 'View', run: () => ui().set({ theme }), checked: () => ui().theme === theme }
}

export async function newDocument(): Promise<void> {
  if (await confirmDiscard()) ui().openDialog('new')
}

export async function openDocument(path?: string): Promise<void> {
  if (path && isModelFile(path)) {
    // A 3D model opens into the picture rather than replacing it.
    const f = await window.sxpaint?.readFile(path)
    if (f) await importModelFile(f.data, f.name, f.path)
    else ui().toast(`Couldn't read ${path}.`, 'error')
    return
  }
  if (!(await confirmDiscard())) return
  if (path) {
    try {
      await openPath(path)
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  } else await openWithDialog()
}

export function registerAppCommands(): void {
  registerCommands([
    // File
    { id: 'file.new', label: 'New…', shortcut: 'Ctrl+N', group: 'File', run: newDocument },
    { id: 'file.open', label: 'Open…', shortcut: 'Ctrl+O', group: 'File', run: () => openDocument() },
    { id: 'file.save', label: 'Save', shortcut: 'Ctrl+S', group: 'File', global: true, run: () => void save() },
    { id: 'file.save-as', label: 'Save as…', shortcut: 'Ctrl+Shift+S', group: 'File', global: true, run: () => void saveAs() },
    exportAs('png', 'PNG image'),
    exportAs('jpg', 'JPEG image'),
    exportAs('webp', 'WebP image'),
    exportAs('bmp', 'Bitmap image'),
    { id: 'file.export-web-component', label: 'Export web component…', group: 'File', run: () => void exportComponentWithDialog() },
    { id: 'file.import', label: 'Insert image from file…', shortcut: 'Ctrl+Shift+O', group: 'File', run: () => void importAsFloating() },
    { id: 'file.quit', label: 'Exit', group: 'File', run: () => window.close() },

    // Edit
    { id: 'edit.undo', label: 'Undo', shortcut: 'Ctrl+Z', group: 'Edit', run: () => editor.undo(), enabled: () => editor.history.canUndo || !!editor.floating },
    { id: 'edit.redo', label: 'Redo', shortcut: 'Ctrl+Y', aliases: ['Ctrl+Shift+Z'], group: 'Edit', run: () => editor.redo(), enabled: () => editor.history.canRedo },
    { id: 'edit.cut', label: 'Cut', shortcut: 'Ctrl+X', group: 'Edit', run: () => void copyToClipboard(true), enabled: () => hasSelection() && paintable() },
    { id: 'edit.copy', label: 'Copy', shortcut: 'Ctrl+C', group: 'Edit', run: () => void copyToClipboard(false) },
    { id: 'edit.paste', label: 'Paste', shortcut: 'Ctrl+V', group: 'Edit', run: () => void pasteFromClipboard(false) },
    { id: 'edit.paste-layer', label: 'Paste as new layer', shortcut: 'Ctrl+Shift+V', group: 'Edit', run: () => void pasteFromClipboard(true) },
    { id: 'edit.delete', label: 'Delete selection', shortcut: 'Delete', aliases: ['Backspace'], group: 'Edit', run: () => editor.deleteSelection(), enabled: hasSelection },
    { id: 'edit.select-all', label: 'Select all', shortcut: 'Ctrl+A', group: 'Edit', run: () => editor.selectAll() },
    { id: 'edit.deselect', label: 'Deselect', shortcut: 'Ctrl+D', group: 'Edit', run: () => editor.deselect(), enabled: hasSelection },
    { id: 'edit.invert-selection', label: 'Invert selection', shortcut: 'Ctrl+Shift+I', group: 'Edit', run: () => editor.invertSelection() },
    {
      id: 'edit.transparent-selection',
      label: 'Transparent selection',
      group: 'Edit',
      run: () => ui().setOption('select', { transparent: !ui().options.select.transparent }),
      checked: () => ui().options.select.transparent
    },
    { id: 'edit.palette', label: 'Find a command…', shortcut: 'Ctrl+K', group: 'Edit', global: true, run: () => {
      window.dispatchEvent(new Event('sxpaint:palette'))
    } },

    // Image
    { id: 'image.crop', label: 'Crop to selection', shortcut: 'Ctrl+Shift+X', group: 'Image', run: () => editor.cropToSelection(), enabled: () => !!editor.selection },
    { id: 'image.resize', label: 'Resize and skew…', shortcut: 'Ctrl+W', group: 'Image', run: () => ui().openDialog('resize') },
    { id: 'image.canvas-size', label: 'Canvas size…', shortcut: 'Ctrl+E', group: 'Image', run: () => ui().openDialog('canvas-size') },
    { id: 'image.rotate-cw', label: 'Rotate right 90°', group: 'Image', run: () => editor.rotateImage('cw') },
    { id: 'image.rotate-ccw', label: 'Rotate left 90°', group: 'Image', run: () => editor.rotateImage('ccw') },
    { id: 'image.rotate-180', label: 'Rotate 180°', group: 'Image', run: () => editor.rotateImage('180') },
    { id: 'image.flip-h', label: 'Flip horizontal', group: 'Image', run: () => editor.rotateImage('flip-h') },
    { id: 'image.flip-v', label: 'Flip vertical', group: 'Image', run: () => editor.rotateImage('flip-v') },

    // Layers
    { id: 'layer.new', label: 'New layer', shortcut: 'Ctrl+Shift+N', group: 'Layers', run: () => void editor.addLayer() },
    { id: 'layer.duplicate', label: 'Duplicate layer', shortcut: 'Ctrl+J', group: 'Layers', run: () => editor.duplicateLayer() },
    { id: 'layer.delete', label: 'Delete layer', group: 'Layers', run: () => editor.deleteLayer(), enabled: () => editor.layers.length > 1 },
    { id: 'layer.merge-down', label: 'Merge down', shortcut: 'Ctrl+M', group: 'Layers', run: () => editor.mergeDown(), enabled: () => editor.layers.indexOf(editor.activeLayer) > 0 },
    { id: 'layer.flatten', label: 'Flatten image', shortcut: 'Ctrl+Shift+E', group: 'Layers', run: () => editor.flatten(), enabled: () => editor.layers.length > 1 },
    {
      id: 'layer.move-up', label: 'Move layer up', shortcut: 'Ctrl+]', group: 'Layers',
      run: () => editor.moveLayer(editor.activeId, editor.layers.indexOf(editor.activeLayer) + 1),
      enabled: () => editor.layers.indexOf(editor.activeLayer) < editor.layers.length - 1
    },
    {
      id: 'layer.move-down', label: 'Move layer down', shortcut: 'Ctrl+[', group: 'Layers',
      run: () => editor.moveLayer(editor.activeId, editor.layers.indexOf(editor.activeLayer) - 1),
      enabled: () => editor.layers.indexOf(editor.activeLayer) > 0
    },
    {
      id: 'layer.toggle-visible', label: 'Show or hide layer', group: 'Layers',
      run: () => editor.setLayerProps(editor.activeId, { visible: !editor.activeLayer.visible }, 'Layer visibility')
    },
    {
      id: 'layer.toggle-lock', label: 'Lock layer', group: 'Layers',
      run: () => editor.setLayerProps(editor.activeId, { locked: !editor.activeLayer.locked }, 'Lock layer'),
      checked: () => editor.activeLayer?.locked ?? false
    },

    // View
    { id: 'view.zoom-in', label: 'Zoom in', shortcut: 'Ctrl+=', aliases: ['Ctrl+Shift+='], group: 'View', global: true, run: () => editor.zoomStep(1) },
    { id: 'view.zoom-out', label: 'Zoom out', shortcut: 'Ctrl+-', group: 'View', global: true, run: () => editor.zoomStep(-1) },
    { id: 'view.actual', label: 'Actual size', shortcut: 'Ctrl+1', group: 'View', run: () => editor.actualSize() },
    { id: 'view.fit', label: 'Fit to window', shortcut: 'Ctrl+0', group: 'View', run: () => editor.fitToWindow() },
    { id: 'view.rulers', label: 'Rulers', shortcut: 'Ctrl+R', group: 'View', run: () => ui().set({ showRulers: !ui().showRulers }), checked: () => ui().showRulers },
    {
      id: 'view.grid', label: 'Gridlines', shortcut: 'Ctrl+G', group: 'View',
      run: () => {
        ui().set({ showGrid: !ui().showGrid })
        editor.invalidate(false)
      },
      checked: () => ui().showGrid
    },
    {
      id: 'view.pixel-grid', label: 'Pixel grid when zoomed in', group: 'View',
      run: () => {
        ui().set({ showPixelGrid: !ui().showPixelGrid })
        editor.invalidate(false)
      },
      checked: () => ui().showPixelGrid
    },
    { id: 'view.status-bar', label: 'Status bar', group: 'View', run: () => ui().set({ showStatusBar: !ui().showStatusBar }), checked: () => ui().showStatusBar },
    { id: 'view.fullscreen', label: 'Full screen', shortcut: 'F11', group: 'View', global: true, run: () => window.sxpaint?.toggleFullScreen() },
    setTheme('system', 'Match system'),
    setTheme('dark', 'Dark'),
    setTheme('light', 'Light'),

    // Tools
    selectMode('rect', 'Rectangle select', 'M'),
    selectMode('lasso', 'Free-form select', 'L'),
    selectMode('wand', 'Magic wand', 'W'),
    tool('crop', 'Crop', 'C', () => cropTool.reset()),
    tool('pencil', 'Pencil', 'P'),
    tool('brush', 'Brushes', 'B'),
    tool('eraser', 'Eraser', 'E'),
    tool('fill', 'Fill with color', 'G'),
    tool('gradient', 'Gradient', 'Shift+G'),
    tool('picker', 'Color picker', 'I'),
    tool('text', 'Text', 'T'),
    tool('shape', 'Shapes', 'U'),
    tool('3d', '3D objects', '3'),
    tool('zoom', 'Magnifier', 'Z'),
    tool('hand', 'Hand', 'H'),
    { id: 'color.swap', label: 'Swap colors', shortcut: 'X', group: 'Colors', run: () => ui().swapColors() },
    { id: 'color.reset', label: 'Default colors', shortcut: 'D', group: 'Colors', run: () => ui().resetColors() },
    { id: 'brush.bigger', label: 'Increase size', shortcut: ']', group: 'Tools', run: () => nudgeSize(1) },
    { id: 'brush.smaller', label: 'Decrease size', shortcut: '[', group: 'Tools', run: () => nudgeSize(-1) },

    // Photo edit
    { id: 'photo.open', label: 'Open a photo and find its segments…', shortcut: 'Ctrl+Shift+P', group: 'Photo edit', run: () => void openPhotoWithDialog() },
    { id: 'photo.segment', label: 'Find segments in this picture', group: 'Photo edit', run: () => void analyzeDocument(), enabled: () => usePhoto.getState().status !== 'working' },
    { id: 'photo.download-all', label: 'Download all segments…', group: 'Photo edit', run: () => void downloadAllSegments(), enabled: () => usePhoto.getState().segments.length > 0 },
    { id: 'photo.clear', label: 'Clear segments', group: 'Photo edit', run: () => clearSegments(), enabled: () => usePhoto.getState().status !== 'idle' },

    // AI & help
    { id: 'ai.connect', label: 'Connect an AI…', group: 'AI', run: () => ui().openDialog('connect-ai') },
    { id: 'help.shortcuts', label: 'Keyboard shortcuts', shortcut: 'Ctrl+/', group: 'Help', global: true, run: () => ui().openDialog('shortcuts') },
    { id: 'help.about', label: 'About sxpaint', group: 'Help', run: () => ui().openDialog('about') }
  ])

  // Keep the editor's tool in sync if the store changes it (e.g. rehydration).
  useUi.subscribe((s, prev) => {
    if (s.tool !== prev.tool && editor.tool?.id !== s.tool) editor.setTool(s.tool)
  })
}
