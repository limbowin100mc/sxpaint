import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, shell } from 'electron'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { AppInfo, FileFilter, OpenedFile, TitleBarColors } from '../shared/ipc'
import { startBridge, getBridgeStatus, getBridgePort } from './bridge'
import { registerSegmentIpc } from './segment/host'
import { fetchGoogleFont, fetchGoogleFontOutline } from './fonts'
import { registerModelIpc } from './models'
import { registerNativeIpc } from './native'
import { registerPowerIpc } from './power'

const TITLE_BAR_HEIGHT = 40
const isDev = !!process.env['ELECTRON_RENDERER_URL']

let mainWindow: BrowserWindow | null = null
let docDirty = false
let forceClose = false
let pendingOpenPath: string | null = findPathArg(process.argv)

function findPathArg(argv: string[]): string | null {
  const exts = ['.png', '.jpg', '.jpeg', '.bmp', '.gif', '.webp', '.sxp', '.svg', '.glb', '.gltf', '.obj', '.stl', '.ply', '.fbx', '.3mf', '.usdz']
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-')) continue
    const lower = arg.toLowerCase()
    if (exts.some((e) => lower.endsWith(e)) && existsSync(arg)) return resolve(arg)
  }
  return null
}

async function readOpenedFile(path: string): Promise<OpenedFile | null> {
  try {
    const buf = await readFile(path)
    return { path, name: basename(path), data: new Uint8Array(buf) }
  } catch {
    return null
  }
}

const recentPath = (): string => join(app.getPath('userData'), 'recent.json')

async function getRecent(): Promise<string[]> {
  try {
    const list = JSON.parse(await readFile(recentPath(), 'utf8')) as string[]
    return list.filter((p) => existsSync(p))
  } catch {
    return []
  }
}

async function addRecent(path: string): Promise<string[]> {
  const list = [path, ...(await getRecent()).filter((p) => p !== path)].slice(0, 10)
  await mkdir(app.getPath('userData'), { recursive: true })
  await writeFile(recentPath(), JSON.stringify(list))
  return list
}

const materialsPath = (): string => join(app.getPath('userData'), 'materials.json')

async function getMaterials(): Promise<Record<string, unknown>> {
  try {
    const data = JSON.parse(await readFile(materialsPath(), 'utf8')) as unknown
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function setMaterials(list: Record<string, unknown>): Promise<void> {
  if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('Materials must be an object keyed by name.')
  await mkdir(app.getPath('userData'), { recursive: true })
  await writeFile(materialsPath(), JSON.stringify(list, null, 1))
}

function createWindow(): void {
  const isMac = process.platform === 'darwin'
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#242424',
    title: 'sxpaint',
    // Packaged builds take the icon from the executable.
    ...(app.isPackaged ? {} : { icon: join(app.getAppPath(), 'resources/icon.png') }),
    titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarOverlay: { color: '#242424', symbolColor: '#ECECEC', height: TITLE_BAR_HEIGHT } }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())

  mainWindow.on('close', (e) => {
    if (docDirty && !forceClose) {
      e.preventDefault()
      mainWindow?.webContents.send('app:request-close')
    }
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // Links in Help open in the user's browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault())

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingOpenPath) {
      mainWindow?.webContents.send('app:open-path', pendingOpenPath)
      pendingOpenPath = null
    }
  })

  // Development aid: SXPAINT_CAPTURE=<file.png> saves a screenshot of the
  // window after load (and every SXPAINT_CAPTURE_EVERY ms if set).
  const capturePath = process.env['SXPAINT_CAPTURE']
  if (capturePath) {
    const every = Number(process.env['SXPAINT_CAPTURE_EVERY'] ?? 0)
    mainWindow.webContents.once('did-finish-load', () => {
      const shot = async (): Promise<void> => {
        const img = await mainWindow?.webContents.capturePage()
        if (img) await writeFile(capturePath, img.toPNG())
      }
      setTimeout(() => {
        void shot()
        if (every > 0) setInterval(() => void shot(), every)
      }, 2000)
    })
  }

  // Development aid: SXPAINT_INPUT=<file.json> replays input events after
  // load, e.g. [{"wait":500},{"type":"mouseDown","x":300,"y":300}, ...].
  const inputScript = process.env['SXPAINT_INPUT']
  if (inputScript) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const steps = JSON.parse(await readFile(inputScript, 'utf8')) as Record<string, unknown>[]
        for (const step of steps) {
          if (typeof step.wait === 'number') await new Promise((r) => setTimeout(r, step.wait as number))
          else if (typeof step.capture === 'string') {
            const img = await mainWindow?.webContents.capturePage()
            if (img) await writeFile(step.capture, img.toPNG())
          } else {
            try {
              mainWindow?.webContents.sendInputEvent(step as unknown as Electron.MouseInputEvent)
            } catch (err) {
              console.error('[input] rejected', JSON.stringify(step), (err as Error).message)
            }
          }
        }
      }, 1500)
    })
  }

  const hash = process.env['SXPAINT_HASH']
  if (isDev) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']! + (hash ? `#${hash}` : ''))
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'), hash ? { hash } : undefined)
  }

  startBridge(() => mainWindow)
}

function registerIpc(): void {
  ipcMain.handle('file:open-dialog', async (_e, filters: FileFilter[]) => {
    if (!mainWindow) return null
    const res = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters })
    if (res.canceled || res.filePaths.length === 0) return null
    return readOpenedFile(res.filePaths[0])
  })

  ipcMain.handle('file:read', (_e, path: string) => readOpenedFile(path))

  ipcMain.handle('file:save-dialog', async (_e, defaultName: string, filters: FileFilter[]) => {
    if (!mainWindow) return null
    const res = await dialog.showSaveDialog(mainWindow, {
      defaultPath: defaultName,
      filters
    })
    return res.canceled || !res.filePath ? null : res.filePath
  })

  ipcMain.handle('file:pick-folder', async (_e, title: string) => {
    if (!mainWindow) return null
    const res = await dialog.showOpenDialog(mainWindow, { title, properties: ['openDirectory', 'createDirectory'] })
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]
  })

  ipcMain.handle('file:write', async (_e, path: string, data: Uint8Array) => {
    // Exports write into subfolders (icons/…) that may not exist yet.
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, Buffer.from(data))
  })

  ipcMain.handle('file:open-with-system', async (_e, path: string) => {
    const problem = await shell.openPath(path)
    if (problem) throw new Error(problem)
  })

  ipcMain.handle('clipboard:write-image', async (_e, png: Uint8Array) => {
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([Buffer.from(png)], { type: 'image/png' }) })])
  })

  ipcMain.handle('clipboard:read-image', async () => {
    for (const item of await clipboard.read()) {
      const type = item.types.find((t) => t.startsWith('image/'))
      if (!type) continue
      const blob = (await item.getType(type)) as Blob
      return new Uint8Array(await blob.arrayBuffer())
    }
    return null
  })

  ipcMain.on('window:titlebar-colors', (_e, colors: TitleBarColors) => {
    if (!mainWindow || process.platform === 'darwin') return
    try {
      mainWindow.setTitleBarOverlay({ ...colors, height: TITLE_BAR_HEIGHT })
      mainWindow.setBackgroundColor(colors.color)
    } catch {
      /* overlay not supported on this platform */
    }
  })

  ipcMain.on('window:toggle-fullscreen', () => {
    if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen())
  })

  ipcMain.on('window:title', (_e, title: string) => mainWindow?.setTitle(title))

  ipcMain.on('doc:dirty', (_e, dirty: boolean) => {
    docDirty = dirty
    mainWindow?.setDocumentEdited(dirty)
  })

  ipcMain.on('app:quit', () => {
    forceClose = true
    mainWindow?.close()
  })

  registerModelIpc()
  registerNativeIpc()
  registerPowerIpc(() => mainWindow)
  ipcMain.handle('materials:get', () => getMaterials())
  ipcMain.handle('materials:set', (_e, list: Record<string, unknown>) => setMaterials(list))
  ipcMain.handle('recent:get', () => getRecent())
  ipcMain.handle('recent:add', (_e, path: string) => addRecent(path))

  ipcMain.handle('app:info', (): AppInfo => {
    const root = app.isPackaged ? process.resourcesPath : app.getAppPath()
    return {
      version: app.getVersion(),
      platform: process.platform,
      mcpServerPath: join(root, app.isPackaged ? 'mcp/server.js' : 'out/mcp/server.js'),
      nodeCommand: 'node',
      bridgePort: getBridgePort()
    }
  })

  ipcMain.handle('bridge:status', () => getBridgeStatus())

  ipcMain.handle('font:google', (_e, family: string, weights: number[], italic: boolean) => fetchGoogleFont(family, weights ?? [], !!italic))
  ipcMain.handle('font:google-outline', (_e, family: string, weight: number, italic: boolean) => fetchGoogleFontOutline(family, weight, !!italic))

  registerSegmentIpc(() => mainWindow)
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
    const path = findPathArg(argv)
    if (path) mainWindow.webContents.send('app:open-path', path)
  })

  app.on('open-file', (e, path) => {
    e.preventDefault()
    if (mainWindow) mainWindow.webContents.send('app:open-path', path)
    else pendingOpenPath = path
  })

  // After a graphics driver reset Chromium keeps a page from using the card again; sxpaint rebuilds and carries on.
  app.disableDomainBlockingFor3DAPIs()

  void app.whenReady().then(() => {
    registerIpc()
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
