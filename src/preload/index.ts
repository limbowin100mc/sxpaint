import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { BridgeRequest, BridgeResponse, BridgeStatus, SegmentProgress, SxPaintApi } from '../shared/ipc'
import type { Strain } from '../shared/power'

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
  openWithSystem: (path) => ipcRenderer.invoke('file:open-with-system', path),
  pickFolder: (title) => ipcRenderer.invoke('file:pick-folder', title),
  segmentImage: (image) => ipcRenderer.invoke('segment:run', image),
  cancelSegment: () => ipcRenderer.send('segment:cancel'),
  onSegmentProgress: (cb) => listen<SegmentProgress>('segment:progress', cb),
  clipboardWriteImage: (png) => ipcRenderer.invoke('clipboard:write-image', png),
  clipboardReadImage: () => ipcRenderer.invoke('clipboard:read-image'),
  setTitleBarColors: (colors) => ipcRenderer.send('window:titlebar-colors', colors),
  toggleFullScreen: () => ipcRenderer.send('window:toggle-fullscreen'),
  setDirty: (dirty) => ipcRenderer.send('doc:dirty', dirty),
  setTitle: (title) => ipcRenderer.send('window:title', title),
  quit: () => ipcRenderer.send('app:quit'),
  getMaterials: () => ipcRenderer.invoke('materials:get'),
  setMaterials: (list) => ipcRenderer.invoke('materials:set', list),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || null
    } catch {
      return null
    }
  },
  listModelSiblings: (path) => ipcRenderer.invoke('model:siblings', path),
  listAssets: () => ipcRenderer.invoke('assets:list'),
  getAsset: (id) => ipcRenderer.invoke('assets:get', id),
  saveAsset: (asset) => ipcRenderer.invoke('assets:save', asset),
  deleteAsset: (id) => ipcRenderer.invoke('assets:delete', id),
  blenderInfo: () => ipcRenderer.invoke('blender:info'),
  blenderRun: (job) => ipcRenderer.invoke('blender:run', job),
  nativeCall: (header, payload) => ipcRenderer.invoke('native:call', header, payload),
  nativeStatus: () => ipcRenderer.invoke('native:status'),
  getPower: (oursMB) => ipcRenderer.invoke('power:get', oursMB),
  setPower: (mode) => ipcRenderer.invoke('power:set', mode),
  onPowerStrain: (cb) => listen<Strain>('power:strain', cb),
  getRecentFiles: () => ipcRenderer.invoke('recent:get'),
  addRecentFile: (path) => ipcRenderer.invoke('recent:add', path),
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  onOpenPath: (cb) => listen<string>('app:open-path', cb),
  onRequestClose: (cb) => listen<void>('app:request-close', () => cb()),
  onBridgeRequest: (cb) => listen<BridgeRequest>('bridge:request', cb),
  onBridgeStatus: (cb) => listen<BridgeStatus>('bridge:status', cb),
  sendBridgeResponse: (res: BridgeResponse) => ipcRenderer.send('bridge:response', res),
  bridgeReady: () => ipcRenderer.send('bridge:ready'),
  getBridgeStatus: (): Promise<BridgeStatus> => ipcRenderer.invoke('bridge:status'),
  fetchGoogleFont: (family, weights, italic) => ipcRenderer.invoke('font:google', family, weights, italic),
  fetchGoogleFontOutline: (family, weight, italic) => ipcRenderer.invoke('font:google-outline', family, weight, italic)
}

contextBridge.exposeInMainWorld('sxpaint', api)
