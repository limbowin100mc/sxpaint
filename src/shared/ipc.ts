// Contract between the preload script (window.sxpaint) and the renderer.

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

export interface TitleBarColors {
  color: string
  symbolColor: string
}

export interface SxPaintApi {
  platform: NodeJS.Platform
  openFile(filters: FileFilter[]): Promise<OpenedFile | null>
  readFile(path: string): Promise<OpenedFile | null>
  saveDialog(defaultName: string, filters: FileFilter[]): Promise<string | null>
  writeFile(path: string, data: Uint8Array): Promise<void>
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
}
