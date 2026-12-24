// Contract between the preload script (window.sxpaint) and the renderer.

import type { RawSegment, SegmentProgress, SegmentResult } from '../main/segment/engine'
import type { PowerInfo, PowerMode, Strain } from './power'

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

/** A file beside a 3D model that the model may refer to (a texture, a buffer, a material library). */
export interface SiblingFile {
  name: string
  path: string
  size: number
}

export type AssetKind = 'object' | 'group' | 'scene' | 'lights'

/** An asset as listed: everything but its data. */
export interface AssetSummary {
  id: string
  name: string
  kind: AssetKind
  tags: string[]
  created: number
  /** A small PNG, as a data URL. */
  thumb?: string
  /** Names of the parts that can be swapped when placing it ("logo"). */
  slots: string[]
}

/** An asset as saved: a piece of a 3D scene (scene-layer data, JSON-safe). */
export interface AssetRecord extends AssetSummary {
  data: Record<string, unknown>
}

export interface BlenderInfo {
  path: string
  version: string
}

export interface BlenderJob {
  op: 'convert' | 'modify' | 'render' | 'info'
  /** A file on disk to start from, or the bytes of one (with its extension). */
  inputPath?: string
  inputData?: Uint8Array
  inputExt?: string
  /** What to write: '.glb', '.fbx', '.blend', '.png'... */
  outputExt?: string
  /** modify: the changes, in order. */
  steps?: Record<string, unknown>[]
  /** render: width, height, samples, engine, transparent... */
  params?: Record<string, unknown>
  /** Files the job reads besides its input (a world picture), by name; their paths reach the script as params.files. */
  extraFiles?: { name: string; data: Uint8Array }[]
  timeoutMs?: number
}

export interface BlenderResult {
  data?: Uint8Array
  ms: number
  version: string
  stats?: { objects: number; triangles: number }
  log: string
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
  /** The user's saved 3D materials, by name (JSON-safe data). */
  getMaterials(): Promise<Record<string, unknown>>
  /** Replaces the saved 3D materials. */
  setMaterials(list: Record<string, unknown>): Promise<void>
  /** Where a dropped file is on disk, or null. */
  pathForFile(file: File): string | null
  /** Files beside a model that it may refer to (textures, buffers). */
  listModelSiblings(path: string): Promise<SiblingFile[]>
  listAssets(): Promise<AssetSummary[]>
  getAsset(id: string): Promise<AssetRecord | null>
  saveAsset(asset: AssetRecord): Promise<void>
  deleteAsset(id: string): Promise<boolean>
  /** Where Blender is installed, or null. */
  blenderInfo(): Promise<BlenderInfo | null>
  /** Runs one job in a background Blender. */
  blenderRun(job: BlenderJob): Promise<BlenderResult>
  /** One request to the native core (its own process). Rejects with a message when it fails or crashes. */
  nativeCall(header: Record<string, unknown>, payload?: Uint8Array): Promise<NativeAnswer>
  /** Whether the native core is installed and what it can do. */
  nativeStatus(): Promise<NativeStatus>
  /** The power mode and what the computer has. `oursMB`: video memory the page counts as its own. */
  getPower(oursMB?: number): Promise<PowerInfo>
  /** Changes the power mode and keeps it for later launches. */
  setPower(mode: PowerMode): Promise<void>
  /** Main memory running short (1 low, 2 nearly out) or fine again (0). */
  onPowerStrain(cb: (level: Strain) => void): () => void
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

/** The native core's answer: its header, and the bytes that came with it. */
export interface NativeAnswer {
  header: Record<string, unknown>
  payload: Uint8Array
}

export interface NativeStatus {
  installed: boolean
  running: boolean
  /** Times the core stopped unexpectedly since the app started. */
  crashes: number
  starts: number
  lastCrash: string | null
  path: string | null
  /** The core's own answer to "info": version, threads, oidn, oidn_device. */
  info?: Record<string, unknown>
  error?: string
}
