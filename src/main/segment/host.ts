// Owns the segmentation worker process: starts it on demand, relays one job
// at a time, and shuts it down after a quiet spell to free its memory.

import { app, ipcMain, utilityProcess, type BrowserWindow, type UtilityProcess } from 'electron'
import { join } from 'node:path'
import type { SegmentResult } from './engine'
import { beNice } from '../power'
import type { WorkerReply, WorkerRequest } from './worker'

const IDLE_MS = 3 * 60 * 1000

interface Job {
  id: number
  resolve: (r: SegmentResult) => void
  reject: (e: Error) => void
}

let worker: UtilityProcess | null = null
let job: Job | null = null
let idleTimer: NodeJS.Timeout | null = null
let seq = 0

function stopWorker(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  worker?.kill()
  worker = null
}

function armIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (!job) stopWorker()
  }, IDLE_MS)
}

function ensureWorker(getWindow: () => BrowserWindow | null): UtilityProcess {
  if (worker) return worker
  const child = utilityProcess.fork(join(__dirname, 'segment-worker.js'), [join(app.getPath('userData'), 'models')], {
    serviceName: 'sxpaint segments',
    stdio: 'inherit'
  })
  // Its process number is there once it runs.
  child.once('spawn', () => beNice(child))
  child.on('message', (msg: WorkerReply) => {
    if (!job || msg.id !== job.id) return
    if (msg.type === 'progress') {
      getWindow()?.webContents.send('segment:progress', msg.progress)
      return
    }
    const done = job
    job = null
    armIdleTimer()
    if (msg.type === 'done') done.resolve(msg.result)
    else done.reject(new Error(msg.cancelled ? 'cancelled' : msg.message))
  })
  child.on('exit', () => {
    if (worker === child) worker = null
    if (job) {
      job.reject(new Error('The segment finder stopped unexpectedly. Try again.'))
      job = null
    }
  })
  worker = child
  return child
}

export function registerSegmentIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle('segment:run', (_e, image: { width: number; height: number; rgba: Uint8Array }) => {
    if (job) {
      // Only the newest request matters; the old one is abandoned.
      worker?.postMessage({ type: 'cancel', id: job.id } satisfies WorkerRequest)
      job.reject(new Error('cancelled'))
      job = null
    }
    const child = ensureWorker(getWindow)
    if (idleTimer) clearTimeout(idleTimer)
    const id = ++seq
    return new Promise<SegmentResult>((resolve, reject) => {
      job = { id, resolve, reject }
      child.postMessage({ type: 'run', id, width: image.width, height: image.height, rgba: image.rgba } satisfies WorkerRequest)
    })
  })

  ipcMain.on('segment:cancel', () => {
    if (!job) return
    worker?.postMessage({ type: 'cancel', id: job.id } satisfies WorkerRequest)
  })

  app.on('before-quit', stopWorker)
}
