/// <reference types="vite/client" />
import type { SxPaintApi } from '@shared/ipc'

declare global {
  interface Window {
    /** Undefined when the renderer runs outside Electron (e.g. a plain browser). */
    sxpaint?: SxPaintApi
  }
}

export {}
