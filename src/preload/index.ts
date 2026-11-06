import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { BridgeRequest, BridgeResponse, BridgeStatus, SxPaintApi } from '../shared/ipc'

function listen<T>(channel: string, cb: (payload: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: SxPaintApi = {
  platform: process.platform,
  openFile: (filters) => ipcRenderer.invoke('file:open-dialog', filters),
  readFile: (path) => ipcRenderer.invoke('file:read', path),
  saveDialog: (defaultName, filters) => ipcRenderer.invoke('file:save-dialog', defaultName, filters),
  writeFile: (path, data) => ipcRenderer.invoke('file:write', path, data),
  clipboardWriteImage: (png) => ipcRenderer.invoke('clipboard:write-image', png),
  clipboardReadImage: () => ipcRenderer.invoke('clipboard:read-image'),
  setTitleBarColors: (colors) => ipcRenderer.send('window:titlebar-colors', colors),
  toggleFullScreen: () => ipcRenderer.send('window:toggle-fullscreen'),
  setDirty: (dirty) => ipcRenderer.send('doc:dirty', dirty),
  setTitle: (title) => ipcRenderer.send('window:title', title),
  quit: () => ipcRenderer.send('app:quit'),
  getRecentFiles: () => ipcRenderer.invoke('recent:get'),
  addRecentFile: (path) => ipcRenderer.invoke('recent:add', path),
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  onOpenPath: (cb) => listen<string>('app:open-path', cb),
  onRequestClose: (cb) => listen<void>('app:request-close', () => cb()),
  onBridgeRequest: (cb) => listen<BridgeRequest>('bridge:request', cb),
  onBridgeStatus: (cb) => listen<BridgeStatus>('bridge:status', cb),
  sendBridgeResponse: (res: BridgeResponse) => ipcRenderer.send('bridge:response', res),
  bridgeReady: () => ipcRenderer.send('bridge:ready'),
  getBridgeStatus: (): Promise<BridgeStatus> => ipcRenderer.invoke('bridge:status')
}

contextBridge.exposeInMainWorld('sxpaint', api)
