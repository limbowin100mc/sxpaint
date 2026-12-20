// Contract between the preload script (window.sxpaint) and the renderer.

import type { RawSegment, SegmentProgress, SegmentResult } from '../main/segment/engine'

export type { RawSegment, SegmentProgress, SegmentResult }

export interface FileFilter {
  name: string
  extensions: string[]
}

export interface OpenedFile {
  path: string
  name: string
  data: Uint8Array
}

export interface AppInfo {
  version: string
  platform: NodeJS.Platform
  mcpServerPath: string
  nodeCommand: string
  bridgePort: number | null
}

export interface BridgeStatus {
  connected: boolean
  clients: string[]
  port: number | null
}

/** A command sent by an AI client (through the MCP server) to the renderer. */
export interface BridgeRequest {
  id: string
  method: string
  params: Record<string, unknown>
  client?: string
}

export interface BridgeResponse {
  id: string
  result?: unknown
  error?: string
}

export interface FontFaceData {
  weight: string
  style: string
  unicodeRange?: string
  data: Uint8Array
}

export interface FontData {
  family: string
  faces: FontFaceData[]
}

export interface TitleBarColors {
  color: string
  symbolColor: string
}

export interface SxPaintApi {
  platform: NodeJS.Platform
  openFile(filters: FileFilter[]): Promise<OpenedFile | null>
  readFile(path: string): Promise<OpenedFile | null>
  saveDialog(defaultName: string, filters: FileFilter[]): Promise<string | null>
  /** Writes a file, creating its folder if needed. */
  writeFile(path: string, data: Uint8Array): Promise<void>
  /** Opens a file with the system's default app (an exported page in the browser). */
  openWithSystem(path: string): Promise<void>
  /** Asks for a folder; null if the user cancels. */
  pickFolder(title: string): Promise<string | null>
  /** Finds and names every object in an RGBA image. Rejects with 'cancelled' if cancelled. */
  segmentImage(image: { width: number; height: number; rgba: Uint8Array }): Promise<SegmentResult>
  cancelSegment(): void
  onSegmentProgress(cb: (progress: SegmentProgress) => void): () => void
  clipboardWriteImage(png: Uint8Array): Promise<void>
  clipboardReadImage(): Promise<Uint8Array | null>
  setTitleBarColors(colors: TitleBarColors): void
  toggleFullScreen(): void
  setDirty(dirty: boolean): void
  setTitle(title: string): void
  quit(): void
  getRecentFiles(): Promise<string[]>
  addRecentFile(path: string): Promise<string[]>
  getAppInfo(): Promise<AppInfo>
  onOpenPath(cb: (path: string) => void): () => void
  onRequestClose(cb: () => void): () => void
  onBridgeRequest(cb: (req: BridgeRequest) => void): () => void
  onBridgeStatus(cb: (status: BridgeStatus) => void): () => void
  sendBridgeResponse(res: BridgeResponse): void
  /** Tells the main process the renderer can now execute AI commands. */
  bridgeReady(): void
  getBridgeStatus(): Promise<BridgeStatus>
  /** Downloads a Google Fonts family (cached on disk). */
  fetchGoogleFont(family: string, weights: number[], italic: boolean): Promise<FontData>
  /** One face of a Google font as TrueType, for glyph outlines (3D text). */
  fetchGoogleFontOutline(family: string, weight: number, italic: boolean): Promise<{ family: string; data: Uint8Array }>
}
