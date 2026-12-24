import type { Layer } from './layer'
import type { Rect } from './geom'

export type HistorySource = 'user' | 'ai'

export interface HistoryEntry {
  label: string
  source: HistorySource
  undo(): void
  redo(): void
  /** Approximate memory held by this entry. */
  bytes: number
  time: number
}

const MAX_ENTRIES = 300
const MAX_BYTES = 768 * 1024 * 1024

export class History {
  entries: HistoryEntry[] = []
  /** Number of entries currently applied. */
  index = 0
  /** Index that matches the last save; -1 when the saved state was trimmed away. */
  savedIndex = 0

  get canUndo(): boolean {
    return this.index > 0
  }

  get canRedo(): boolean {
    return this.index < this.entries.length
  }

  get isDirty(): boolean {
    return this.index !== this.savedIndex
  }

  push(entry: HistoryEntry): void {
    if (this.index < this.entries.length) {
      this.entries.length = this.index
      if (this.savedIndex > this.index) this.savedIndex = -1
    }
    this.entries.push(entry)
    this.index++
    this.trim()
  }

  undo(): HistoryEntry | null {
    if (!this.canUndo) return null
    const e = this.entries[--this.index]
    e.undo()
    return e
  }

  redo(): HistoryEntry | null {
    if (!this.canRedo) return null
    const e = this.entries[this.index++]
    e.redo()
    return e
  }

  /** Moves to the state after `count` entries are applied. */
  jumpTo(count: number): void {
    while (this.index > count && this.canUndo) this.undo()
    while (this.index < count && this.canRedo) this.redo()
  }

  markSaved(): void {
    this.savedIndex = this.index
  }

  /**
   * Joins the entries pushed since `from` (an earlier `index`) into one, so
   * work made of several kinds of change (scene edits and keyframes, say)
   * undoes in one step.
   */
  squash(from: number, label: string): void {
    if (from < 0 || from > this.index || this.index - from < 2 || this.index !== this.entries.length) return
    const parts = this.entries.splice(from)
    this.index = from
    if (this.savedIndex > from) this.savedIndex = -1
    this.entries.push({
      label,
      source: parts[0].source,
      time: parts[parts.length - 1].time,
      bytes: parts.reduce((n, e) => n + e.bytes, 0),
      undo: () => {
        for (let i = parts.length - 1; i >= 0; i--) parts[i].undo()
      },
      redo: () => {
        for (const e of parts) e.redo()
      }
    })
    this.index++
  }

  clear(): void {
    this.entries = []
    this.index = 0
    this.savedIndex = 0
  }

  private trim(): void {
    let total = this.entries.reduce((s, e) => s + e.bytes, 0)
    while (this.entries.length > 1 && (this.entries.length > MAX_ENTRIES || total > MAX_BYTES)) {
      const dropped = this.entries.shift()!
      total -= dropped.bytes
      this.index--
      this.savedIndex = this.savedIndex > 0 ? this.savedIndex - 1 : -1
    }
  }
}

/** Undo entry that swaps a rectangle of pixels on one layer. */
export function pixelPatch(
  label: string,
  layer: Layer,
  rect: Rect,
  before: ImageData,
  source: HistorySource,
  onApply: () => void
): HistoryEntry {
  const after = layer.ctx.getImageData(rect.x, rect.y, rect.w, rect.h)
  return {
    label,
    source,
    time: Date.now(),
    bytes: before.data.byteLength * 2,
    undo: () => {
      layer.ctx.putImageData(before, rect.x, rect.y)
      layer.touch()
      onApply()
    },
    redo: () => {
      layer.ctx.putImageData(after, rect.x, rect.y)
      layer.touch()
      onApply()
    }
  }
}
