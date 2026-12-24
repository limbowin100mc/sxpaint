// Local WebSocket bridge between AI clients (the MCP server) and the renderer.
//
// Security model: the server binds to 127.0.0.1 only, requires a random token
// that is written to ~/.sxpaint/bridge.json (readable only by this user), and
// rejects any connection carrying an Origin header, so web pages open in a
// browser can never reach the canvas.

import { app, ipcMain, type BrowserWindow } from 'electron'
import { WebSocketServer, type WebSocket } from 'ws'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { BridgeRequest, BridgeResponse, BridgeStatus } from '../shared/ipc'
import { BRIDGE_PORTS, type BridgeDiscovery, type BridgeWelcome } from '../shared/bridge'
import { METHODS } from '../shared/protocol'

interface Client {
  ws: WebSocket
  name: string
}

interface Pending {
  ws: WebSocket
  clientId: string | number
  timer: NodeJS.Timeout
}

const REQUEST_TIMEOUT_MS = 120_000

let port: number | null = null
let rendererReady = false
let queue: BridgeRequest[] = []
const clients = new Set<Client>()
const pending = new Map<string, Pending>()
let seq = 0
let getWindow: () => BrowserWindow | null = () => null

export const discoveryPath = join(homedir(), '.sxpaint', 'bridge.json')

export function getBridgePort(): number | null {
  return port
}

export function getBridgeStatus(): BridgeStatus {
  return { connected: clients.size > 0, clients: [...clients].map((c) => c.name), port }
}

function broadcastStatus(): void {
  getWindow()?.webContents.send('bridge:status', getBridgeStatus())
}

/** How long after an AI's last request the window may go back to sleep behind others. */
const AWAKE_MS = 90_000
let sleepTimer: NodeJS.Timeout | null = null

/**
 * An AI usually works while another window covers sxpaint. Chromium then slows
 * timers, after five minutes to one a minute, and a render that waits on them
 * all but stops. So the window stays awake while requests keep coming.
 */
function keepAwake(win: BrowserWindow): void {
  if (sleepTimer) clearTimeout(sleepTimer)
  else win.webContents.setBackgroundThrottling(false)
  sleepTimer = setTimeout(() => {
    sleepTimer = null
    if (!win.isDestroyed()) win.webContents.setBackgroundThrottling(true)
  }, AWAKE_MS)
}

function dispatch(req: BridgeRequest): void {
  const win = getWindow()
  if (win) keepAwake(win)
  if (!win || !rendererReady) {
    queue.push(req)
    return
  }
  win.webContents.send('bridge:request', req)
}

function reply(ws: WebSocket, msg: object): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg))
}

function listenOn(candidate: number, token: string): Promise<WebSocketServer> {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: candidate,
      maxPayload: 64 * 1024 * 1024,
      verifyClient: (info, done) => {
        if (info.req.headers.origin) return done(false, 403, 'Browser connections are not allowed')
        const url = new URL(info.req.url ?? '/', 'http://localhost')
        if (url.searchParams.get('token') !== token) return done(false, 401, 'Bad token')
        done(true)
      }
    })
    wss.once('listening', () => resolve(wss))
    wss.once('error', reject)
  })
}

export async function startBridge(windowGetter: () => BrowserWindow | null): Promise<void> {
  getWindow = windowGetter
  if (port !== null) return

  const token = randomBytes(24).toString('hex')
  let wss: WebSocketServer | null = null
  for (const candidate of BRIDGE_PORTS) {
    try {
      wss = await listenOn(candidate, token)
      port = candidate
      break
    } catch {
      /* port busy, try the next one */
    }
  }
  if (!wss || port === null) {
    console.error('[bridge] no free port; AI connections are disabled')
    return
  }

  const discovery: BridgeDiscovery = {
    port,
    token,
    pid: process.pid,
    launch: {
      command: process.execPath,
      args: app.isPackaged ? [] : [app.getAppPath()]
    }
  }
  mkdirSync(join(homedir(), '.sxpaint'), { recursive: true })
  // Left in place on quit: the MCP server uses `launch` to reopen sxpaint, and
  // a stale port/token simply fails to connect.
  writeFileSync(discoveryPath, JSON.stringify(discovery, null, 2), { mode: 0o600 })

  wss.on('connection', (ws) => {
    const client: Client = { ws, name: 'AI client' }
    clients.add(client)
    broadcastStatus()

    ws.on('message', (raw) => {
      let msg: { type?: string; id?: string | number; method?: string; params?: Record<string, unknown>; client?: string }
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      if (msg.type === 'hello') {
        client.name = String(msg.client ?? 'AI client').slice(0, 60)
        broadcastStatus()
        const welcome: BridgeWelcome = { type: 'welcome', app: 'sxpaint', version: app.getVersion(), methods: [...METHODS] }
        reply(ws, welcome)
        return
      }
      if (msg.id === undefined || typeof msg.method !== 'string') return
      const id = `r${++seq}`
      const timer = setTimeout(() => {
        pending.delete(id)
        reply(ws, { id: msg.id, error: `sxpaint did not answer "${msg.method}" within ${REQUEST_TIMEOUT_MS / 1000}s` })
      }, REQUEST_TIMEOUT_MS)
      pending.set(id, { ws, clientId: msg.id, timer })
      dispatch({ id, method: msg.method, params: msg.params ?? {}, client: client.name })
    })

    ws.on('close', () => {
      clients.delete(client)
      broadcastStatus()
    })
  })

  ipcMain.on('bridge:response', (_e, res: BridgeResponse) => {
    const p = pending.get(res.id)
    if (!p) return
    clearTimeout(p.timer)
    pending.delete(res.id)
    reply(p.ws, { id: p.clientId, result: res.result, error: res.error })
  })

  ipcMain.on('bridge:ready', () => {
    rendererReady = true
    const win = getWindow()
    const queued = queue
    queue = []
    for (const req of queued) win?.webContents.send('bridge:request', req)
    broadcastStatus()
  })

  // A reload drops the renderer's listener until it says it's ready again.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('did-start-loading', () => {
      if (contents === getWindow()?.webContents) rendererReady = false
    })
  })
}
