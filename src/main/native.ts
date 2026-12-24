// The native core (native/ → sxcore.exe) runs as its own process: heavy work
// such as denoising goes there, and if it crashes the app and the document
// carry on. It starts on first use and again after a crash.
//
// The path tracer ("rt_..." requests) gets a core of its own: a picture being
// traced and a denoise or a cloth never wait for each other, and a graphics
// driver that gives up takes only the tracer with it.

import { app, ipcMain } from 'electron'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { NativeAnswer, NativeStatus } from '../shared/ipc'
import { AnswerReader } from './native-reader'
import { beNice, heavyThreads } from './power'

/** How long one request may take before the core is taken to be stuck and restarted. */
const TIMEOUT_MS = 120_000

interface Pending {
  resolve: (a: NativeAnswer) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
  op: string
  role: Role
}

type Role = 'work' | 'trace'
const procs: Record<Role, ChildProcessWithoutNullStreams | null> = { work: null, trace: null }
let nextId = 1
const pending = new Map<number, Pending>()
let crashes = 0
let lastCrash: string | null = null
let starts = 0

function corePath(): string | null {
  const exe = process.platform === 'win32' ? 'sxcore.exe' : 'sxcore'
  const candidates = [
    process.env['SXPAINT_CORE'],
    join(__dirname, '..', 'native', exe),
    join(process.resourcesPath ?? '', 'native', exe),
    join(app.getAppPath(), 'out', 'native', exe)
  ]
  return candidates.find((p): p is string => !!p && existsSync(p)) ?? null
}

function failAll(role: Role, message: string): void {
  for (const [id, p] of pending) {
    if (p.role !== role) continue
    clearTimeout(p.timer)
    p.reject(new Error(message))
    pending.delete(id)
  }
}

function start(role: Role): ChildProcessWithoutNullStreams {
  const running = procs[role]
  if (running) return running
  const path = corePath()
  if (!path) throw new Error("The native core isn't installed (npm run build:native builds it).")
  const child = spawn(path, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  beNice(child)
  starts++
  const reader = new AnswerReader((header, payload) => {
    const id = Number(header['id'])
    const p = pending.get(id)
    if (!p) return
    pending.delete(id)
    clearTimeout(p.timer)
    if (header['ok'] === false) p.reject(new Error(String(header['error'] ?? 'The native core failed.')))
    else p.resolve({ header, payload })
  })
  child.stdout.on('data', (chunk: Buffer) => reader.push(chunk))
  child.stderr.on('data', (d: Buffer) => console.warn('[sxcore]', d.toString().trim()))
  child.on('error', (err) => {
    if (procs[role] === child) procs[role] = null
    failAll(role, `The native core couldn't run: ${err.message}`)
  })
  child.on('exit', (code, signal) => {
    if (procs[role] === child) procs[role] = null
    const mine = [...pending.values()].filter((p) => p.role === role)
    if (code === 0 && !mine.length) return
    crashes++
    const how = signal ? `signal ${signal}` : `exit code ${code === 3221225477 ? '0xC0000005 (access violation)' : code}`
    lastCrash = `${new Date().toISOString()}: ${how}`
    const ops = [...new Set(mine.map((p) => p.op))].join(', ')
    failAll(role, `The native core stopped (${how})${ops ? ` during ${ops}` : ''}. Your document is fine; the next request starts the core again.`)
  })
  procs[role] = child
  return child
}

/** Sends one request to the core. `payload` carries pixel buffers. */
export function nativeCall(header: Record<string, unknown>, payload?: Uint8Array): Promise<NativeAnswer> {
  return new Promise((resolve, reject) => {
    const op = String(header['op'] ?? '')
    const role: Role = op.startsWith('rt_') ? 'trace' : 'work'
    let child: ChildProcessWithoutNullStreams
    try {
      child = start(role)
    } catch (err) {
      reject(err as Error)
      return
    }
    const id = nextId++
    const timer = setTimeout(() => {
      if (!pending.has(id)) return
      pending.delete(id)
      reject(new Error(`The native core took more than ${TIMEOUT_MS / 1000} s on ${op}; it was restarted.`))
      child.kill()
    }, TIMEOUT_MS)
    pending.set(id, { resolve, reject, timer, op, role })
    const head = Buffer.from(JSON.stringify({ threads: heavyThreads(), ...header, id }), 'utf8')
    const body = payload ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength) : Buffer.alloc(0)
    const lens = Buffer.alloc(8)
    lens.writeUInt32LE(head.length, 0)
    lens.writeUInt32LE(body.length, 4)
    child.stdin.write(lens)
    child.stdin.write(head)
    if (body.length) child.stdin.write(body)
  })
}

export async function nativeStatus(): Promise<NativeStatus> {
  const path = corePath()
  if (!path) return { installed: false, running: false, crashes, starts, lastCrash, path: null }
  try {
    const { header } = await nativeCall({ op: 'info' })
    return { installed: true, running: !!procs.work, crashes, starts, lastCrash, path, info: header }
  } catch (err) {
    return { installed: true, running: false, crashes, starts, lastCrash, path, error: (err as Error).message }
  }
}

export function registerNativeIpc(): void {
  ipcMain.handle('native:call', (_e, header: Record<string, unknown>, payload?: Uint8Array) => nativeCall(header, payload))
  ipcMain.handle('native:status', () => nativeStatus())
  app.on('will-quit', () => {
    for (const role of ['work', 'trace'] as const) {
      procs[role]?.kill()
      procs[role] = null
    }
  })
}
