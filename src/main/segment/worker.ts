// Runs the segmentation models in their own process, so the app stays
// responsive and all of the models' memory is returned when it exits.

import { SegmentEngine, type SegmentProgress, type SegmentResult } from './engine'

export type WorkerRequest =
  | { type: 'run'; id: number; width: number; height: number; rgba: Uint8Array }
  | { type: 'cancel'; id: number }

export type WorkerReply =
  | { type: 'progress'; id: number; progress: SegmentProgress }
  | { type: 'done'; id: number; result: SegmentResult }
  | { type: 'error'; id: number; message: string; cancelled: boolean }

const engine = new SegmentEngine({
  cacheDir: process.argv[2],
  device: process.env['SXPAINT_SEGMENT_DEVICE'] || undefined,
  log: (msg) => console.log(`[segments] ${msg}`)
})

const cancelled = new Set<number>()
const port = process.parentPort
const reply = (msg: WorkerReply): void => port.postMessage(msg)

port.on('message', (e) => {
  const msg = e.data as WorkerRequest
  if (msg.type === 'cancel') {
    cancelled.add(msg.id)
    return
  }
  const { id } = msg
  let lastSent = 0
  engine
    .segment(
      { width: msg.width, height: msg.height, rgba: msg.rgba },
      (progress) => {
        // Progress can tick hundreds of times a second; the UI needs far fewer.
        const now = Date.now()
        if (now - lastSent < 60 && progress.progress < 1) return
        lastSent = now
        reply({ type: 'progress', id, progress })
      },
      () => cancelled.has(id)
    )
    .then((result) => reply({ type: 'done', id, result }))
    .catch((err: Error) => reply({ type: 'error', id, message: err.message, cancelled: err.message === 'cancelled' }))
    .finally(() => cancelled.delete(id))
})
