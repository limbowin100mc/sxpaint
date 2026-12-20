import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { BLACK, WHITE, sameColor, type RGBA } from '../engine/color'

export type ToolId =
  | 'select' | 'crop' | 'pencil' | 'brush' | 'eraser' | 'fill' | 'gradient'
  | 'picker' | 'text' | 'shape' | '3d' | 'zoom' | 'hand'

export type SelectMode = 'rect' | 'lasso' | 'wand'

export type BrushType =
  | 'round' | 'calligraphy' | 'calligraphy2' | 'airbrush' | 'oil'
  | 'crayon' | 'marker' | 'pencil' | 'watercolor'

export type ShapeKind =
  | 'line' | 'curve' | 'rect' | 'roundrect' | 'ellipse' | 'polygon' | 'triangle'
  | 'right-triangle' | 'diamond' | 'pentagon' | 'hexagon' | 'arrow-right' | 'arrow-left'
  | 'arrow-up' | 'arrow-down' | 'star4' | 'star5' | 'star6' | 'callout-rect'
  | 'callout-round' | 'callout-cloud' | 'heart' | 'lightning'

export type OutlineStyle = 'none' | 'solid' | 'dashed' | 'dotted' | BrushType
export type FillStyle = 'none' | 'solid'

export type Theme = 'system' | 'dark' | 'light'

export interface BrushOptions {
  type: BrushType
  size: number
  opacity: number
  hardness: number
  smoothing: number
  pressureSize: boolean
  pressureOpacity: boolean
}

export interface ToolOptions {
  brush: BrushOptions
  pencil: { size: number }
  eraser: { size: number; opacity: number; hardness: number; toSecondary: boolean }
  shape: { kind: ShapeKind; strokeWidth: number; outline: OutlineStyle; fill: FillStyle; opacity: number }
  fill: { tolerance: number; sampleAll: boolean; contiguous: boolean }
  gradient: { kind: 'linear' | 'radial'; toTransparent: boolean }
  select: { mode: SelectMode; transparent: boolean; tolerance: number; contiguous: boolean; sampleAll: boolean }
  text: {
    font: string
    size: number
    bold: boolean
    italic: boolean
    underline: boolean
    strike: boolean
    align: 'left' | 'center' | 'right'
    background: boolean
  }
  picker: { sampleAll: boolean }
}

export type DialogId =
  | 'new' | 'resize' | 'canvas-size' | 'filter' | 'connect-ai' | 'shortcuts'
  | 'about' | 'unsaved' | 'layer-props' | 'remove-bg' | 'export-motion' | 'export-sidebar'
  | 'add-generator' | 'load-font'

export interface DialogState {
  id: DialogId
  props?: Record<string, unknown>
}

export interface Toast {
  id: number
  text: string
  tone: 'info' | 'error' | 'ai'
}

export interface UiState {
  tool: ToolId
  primary: RGBA
  secondary: RGBA
  recentColors: RGBA[]
  customColors: RGBA[]
  options: ToolOptions
  theme: Theme
  showRulers: boolean
  showGrid: boolean
  gridSize: number
  showPixelGrid: boolean
  showStatusBar: boolean
  rightTab: 'layers' | 'effects' | 'history' | 'segments'
  dialog: DialogState | null
  toasts: Toast[]
  /** Paint 3D's 3D view: orbit the scene instead of editing objects. */
  view3d: boolean
  /** Dock panels the user has collapsed, by id. */
  collapsed: Record<string, boolean>

  setTool(tool: ToolId): void
  setPrimary(c: RGBA): void
  setSecondary(c: RGBA): void
  swapColors(): void
  resetColors(): void
  pushRecentColor(c: RGBA): void
  addCustomColor(c: RGBA): void
  setOption<K extends keyof ToolOptions>(tool: K, patch: Partial<ToolOptions[K]>): void
  set(patch: Partial<UiState>): void
  openDialog(id: DialogId, props?: Record<string, unknown>): void
  closeDialog(): void
  toast(text: string, tone?: Toast['tone']): void
  dismissToast(id: number): void
}

let toastSeq = 0

export const DEFAULT_OPTIONS: ToolOptions = {
  brush: { type: 'round', size: 12, opacity: 1, hardness: 0.75, smoothing: 0.35, pressureSize: true, pressureOpacity: false },
  pencil: { size: 1 },
  eraser: { size: 24, opacity: 1, hardness: 0.85, toSecondary: false },
  shape: { kind: 'rect', strokeWidth: 4, outline: 'solid', fill: 'none', opacity: 1 },
  fill: { tolerance: 12, sampleAll: false, contiguous: true },
  gradient: { kind: 'linear', toTransparent: false },
  select: { mode: 'rect', transparent: false, tolerance: 24, contiguous: true, sampleAll: false },
  text: {
    font: 'Instrument Sans Variable',
    size: 36,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    align: 'left',
    background: false
  },
  picker: { sampleAll: true }
}

export const useUi = create<UiState>()(
  persist(
    (set, get) => ({
      tool: 'brush',
      primary: BLACK,
      secondary: WHITE,
      recentColors: [],
      customColors: [],
      options: DEFAULT_OPTIONS,
      theme: 'system',
      showRulers: false,
      showGrid: false,
      gridSize: 32,
      showPixelGrid: true,
      showStatusBar: true,
      rightTab: 'layers',
      dialog: null,
      toasts: [],
      view3d: false,
      collapsed: {},

      setTool: (tool) => set({ tool }),
      setPrimary: (primary) => set({ primary }),
      setSecondary: (secondary) => set({ secondary }),
      swapColors: () => set((s) => ({ primary: s.secondary, secondary: s.primary })),
      resetColors: () => set({ primary: BLACK, secondary: WHITE }),
      pushRecentColor: (c) => {
        const list = [c, ...get().recentColors.filter((r) => !sameColor(r, c))].slice(0, 10)
        set({ recentColors: list })
      },
      addCustomColor: (c) => {
        if (get().customColors.some((r) => sameColor(r, c))) return
        set({ customColors: [...get().customColors, c].slice(-20) })
      },
      setOption: (tool, patch) =>
        set((s) => ({ options: { ...s.options, [tool]: { ...s.options[tool], ...patch } } })),
      set: (patch) => set(patch),
      openDialog: (id, props) => set({ dialog: { id, props } }),
      closeDialog: () => set({ dialog: null }),
      toast: (text, tone = 'info') => {
        const id = ++toastSeq
        set((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, tone }] }))
        setTimeout(() => get().dismissToast(id), tone === 'error' ? 6000 : 3200)
      },
      dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
    }),
    {
      name: 'sxpaint-ui',
      version: 1,
      partialize: (s) => ({
        tool: s.tool === '3d' ? 'brush' : s.tool,
        primary: s.primary,
        secondary: s.secondary,
        recentColors: s.recentColors,
        customColors: s.customColors,
        options: s.options,
        theme: s.theme,
        showRulers: s.showRulers,
        showGrid: s.showGrid,
        gridSize: s.gridSize,
        showPixelGrid: s.showPixelGrid,
        showStatusBar: s.showStatusBar,
        rightTab: s.rightTab,
        collapsed: s.collapsed
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<UiState>
        const options = { ...DEFAULT_OPTIONS } as ToolOptions
        for (const key of Object.keys(DEFAULT_OPTIONS) as (keyof ToolOptions)[]) {
          options[key] = { ...DEFAULT_OPTIONS[key], ...(p.options?.[key] ?? {}) } as never
        }
        return { ...current, ...p, options }
      }
    }
  )
)

export const ui = (): UiState => useUi.getState()
