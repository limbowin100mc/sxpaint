// Finds every object in a picture and names it, entirely on this machine.
//
// SAM 2.1 proposes masks from a grid of point prompts (over the whole image
// and over overlapping tiles, so small details get their own close-up pass),
// duplicates are merged, and Florence-2 names each surviving region. Text is
// found by Florence-2's OCR and cut out with box prompts.
//
// This file has no Electron imports so it can be exercised from plain Node.

/* eslint-disable @typescript-eslint/no-explicit-any */

export type SegmentStage = 'download' | 'load' | 'scan' | 'name' | 'finish'

export interface SegmentProgress {
  stage: SegmentStage
  /** 0..1 within the stage. */
  progress: number
  note?: string
}

export interface RawSegment {
  label: string
  /** 'text' for lettering found by OCR, otherwise 'object'. */
  kind: 'object' | 'text'
  score: number
  /** Bounding box in input-image pixels. */
  x: number
  y: number
  w: number
  h: number
  /** Coverage (0..255) for each pixel of the bounding box, row by row. */
  alpha: Uint8Array
  /** Number of covered pixels. */
  area: number
}

export interface SegmentResult {
  width: number
  height: number
  segments: RawSegment[]
  device: string
  ms: number
}

export interface EngineOptions {
  cacheDir: string
  /** Force a device ('dml', 'cpu'); by default the GPU is tried first. */
  device?: string
  log?: (msg: string) => void
}

const SAM_ID = 'onnx-community/sam2.1-hiera-base-plus-ONNX'
const FLORENCE_ID = 'onnx-community/Florence-2-base-ft'

const LOW = 256 // SAM's mask resolution per view
const LOGIT_SCALE = 8 // logits are kept as int8 = logit * 8, clamped

interface View {
  x: number
  y: number
  w: number
  h: number
  /** Which sides lie on the image border (masks may touch those). */
  edge: { l: boolean; t: boolean; r: boolean; b: boolean }
  tile: boolean
}

interface Candidate {
  view: View
  score: number
  /** Low-res bounding box inside the view, inclusive-exclusive. */
  lx0: number
  ly0: number
  lx1: number
  ly1: number
  /** int8 logits for the low-res bounding box. */
  logits: Int8Array
  area: number
  /** Bounding box in image pixels. */
  bx0: number
  by0: number
  bx1: number
  by1: number
  /** Coarse global mask, for comparing candidates from different views. */
  coarse?: { x0: number; y0: number; w: number; h: number; bits: Uint8Array; area: number }
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

export class SegmentEngine {
  private T: any = null
  private sam: any = null
  private samProcessor: any = null
  private florence: any = null
  private florenceProcessor: any = null
  private device = 'cpu'
  private loading: Promise<void> | null = null
  private readonly opts: EngineOptions

  constructor(opts: EngineOptions) {
    this.opts = opts
  }

  private log(msg: string): void {
    this.opts.log?.(msg)
  }

  /** Downloads (first run only) and loads both models. */
  load(onProgress?: (p: SegmentProgress) => void): Promise<void> {
    this.loading ??= this.doLoad(onProgress).catch((err) => {
      this.loading = null
      throw err
    })
    return this.loading
  }

  private async doLoad(onProgress?: (p: SegmentProgress) => void): Promise<void> {
    const T = (this.T = await import('@huggingface/transformers'))
    T.env.cacheDir = this.opts.cacheDir
    T.env.allowLocalModels = false

    // One combined download bar across every model file.
    const files = new Map<string, { loaded: number; total: number }>()
    let downloading = false
    const progress_callback = (e: any): void => {
      if (e.status !== 'progress' || !e.total) return
      files.set(`${e.name}/${e.file}`, { loaded: e.loaded, total: e.total })
      // Cached files report a single 100% tick; only show a bar for real downloads.
      if (e.loaded < e.total) downloading = true
      if (!downloading) return
      let loaded = 0, total = 0
      for (const f of files.values()) {
        loaded += f.loaded
        total += f.total
      }
      onProgress?.({
        stage: 'download',
        progress: total ? loaded / total : 0,
        note: `${(loaded / 1e6).toFixed(0)} of ${(total / 1e6).toFixed(0)} MB`
      })
    }

    const wanted = this.opts.device ? [this.opts.device] : process.platform === 'win32' ? ['dml', 'cpu'] : ['cpu']
    let lastError: unknown = null
    for (const device of wanted) {
      try {
        onProgress?.({ stage: 'load', progress: 0 })
        // Half precision on the GPU halves the download; the CPU wants full floats.
        const gpu = device !== 'cpu'
        this.sam = await T.Sam2Model.from_pretrained(SAM_ID, { device: device as any, dtype: gpu ? 'fp16' : 'fp32', progress_callback })
        this.samProcessor = await T.AutoProcessor.from_pretrained(SAM_ID, { progress_callback })
        onProgress?.({ stage: 'load', progress: 0.5 })
        // Florence-2's half-precision decoder export doesn't load, so it stays in full floats.
        this.florence = await T.Florence2ForConditionalGeneration.from_pretrained(FLORENCE_ID, {
          device: device as any,
          dtype: 'fp32',
          progress_callback
        })
        this.florenceProcessor = await T.AutoProcessor.from_pretrained(FLORENCE_ID, { progress_callback })
        this.device = device
        await this.selfTest()
        this.log(`models ready on ${device}`)
        onProgress?.({ stage: 'load', progress: 1 })
        return
      } catch (err) {
        lastError = err
        this.log(`could not use ${device}: ${(err as Error).message}`)
        this.sam = this.florence = null
      }
    }
    throw lastError instanceof Error ? lastError : new Error('The segmentation models could not be loaded.')
  }

  /** A tiny end-to-end run, so a broken GPU path falls back to the CPU. */
  private async selfTest(): Promise<void> {
    const n = 64
    const rgb = new Uint8ClampedArray(n * n * 3)
    for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 37) & 255
    const img = new this.T.RawImage(rgb, n, n, 3)
    const emb = await this.embed(img)
    const out = await this.decodePoints(emb, new Float32Array([512, 512]), 1)
    const v = out.iou[0]
    if (!Number.isFinite(v)) throw new Error('the mask model returned invalid numbers')
    const label = await this.describe([{ image: img, box: [8, 8, 56, 56] }])
    if (typeof label[0] !== 'string') throw new Error('the naming model returned nothing')
  }

  // ── SAM ───────────────────────────────────────────────────────────────

  private async embed(image: any): Promise<Record<string, any>> {
    const inputs = await this.samProcessor(image)
    return this.sam.get_image_embeddings({ pixel_values: inputs.pixel_values })
  }

  /**
   * The exported decoder takes one prompt per image, so to decode a batch of
   * prompts the embeddings are repeated. This is built once per view and
   * reused for every batch: allocating it per batch costs gigabytes of churn.
   */
  private repeatEmbeddings(emb: Record<string, any>, count: number): Record<string, any> {
    if (count === 1) return emb
    const { Tensor } = this.T
    const feeds: Record<string, any> = {}
    for (const k in emb) {
      const t = emb[k]
      const n = t.data.length
      const data = new (t.data.constructor as any)(n * count)
      for (let i = 0; i < count; i++) data.set(t.data, i * n)
      feeds[k] = new Tensor(t.type, data, [count, ...t.dims.slice(1)])
    }
    return feeds
  }

  /**
   * Runs one single-point prompt per repeated embedding (points in the
   * model's 1024 space). `points` must hold exactly `count` points.
   */
  private async decodePoints(
    feeds: Record<string, any>, points: Float32Array, count: number
  ): Promise<{ masks: Float32Array; iou: Float32Array; obj: Float32Array }> {
    const { Tensor } = this.T
    const out = await this.sam({
      ...feeds,
      input_points: new Tensor('float32', points, [count, 1, 1, 2]),
      input_labels: new Tensor('int64', BigInt64Array.from({ length: count }, () => 1n), [count, 1, 1])
    })
    return { masks: toFloat32(out.pred_masks), iou: toFloat32(out.iou_scores), obj: toFloat32(out.object_score_logits) }
  }

  /** Runs box prompts (boxes in the model's 1024 space), all in one call. */
  private async decodeBoxes(
    emb: Record<string, any>, boxes: Float32Array, count: number
  ): Promise<{ masks: Float32Array; iou: Float32Array }> {
    const { Tensor } = this.T
    const session = this.sam.sessions['prompt_encoder_mask_decoder']
    const feeds: Record<string, any> = {
      input_boxes: new Tensor('float32', boxes, [1, count, 4]).ort_tensor,
      input_points: new Tensor('float32', new Float32Array(0), [1, 1, 0, 2]).ort_tensor,
      input_labels: new Tensor('int64', new BigInt64Array(0), [1, 1, 0]).ort_tensor
    }
    for (const k in emb) feeds[k] = emb[k].ort_tensor
    const out = await session.run(feeds)
    return { masks: toFloat32(new Tensor(out.pred_masks)), iou: toFloat32(new Tensor(out.iou_scores)) }
  }

  // ── Florence-2 ────────────────────────────────────────────────────────

  private async generate(images: any[], prompts: string[], maxTokens: number): Promise<string[]> {
    const inputs = await this.florenceProcessor(images, prompts)
    const ids = await this.florence.generate({ ...inputs, max_new_tokens: maxTokens, num_beams: 1, do_sample: false })
    return this.florenceProcessor.batch_decode(ids, { skip_special_tokens: false })
  }

  /** Names the region `box` (x0, y0, x1, y1 in pixels) of each image. */
  private async describe(items: { image: any; box: [number, number, number, number] }[]): Promise<string[]> {
    const prompts = items.map(({ image, box }) => {
      const loc = (v: number, size: number): string => `<loc_${clamp(Math.round((v / size) * 999), 0, 999)}>`
      return `What does the region ${loc(box[0], image.width)}${loc(box[1], image.height)}${loc(box[2], image.width)}${loc(box[3], image.height)} describe?`
    })
    const texts = await this.generate(items.map((i) => i.image), prompts, 24)
    return texts.map(cleanLabel)
  }

  // ── The pipeline ──────────────────────────────────────────────────────

  async segment(
    input: { width: number; height: number; rgba: Uint8Array },
    onProgress?: (p: SegmentProgress) => void,
    isCancelled: () => boolean = () => false
  ): Promise<SegmentResult> {
    const started = Date.now()
    await this.load(onProgress)
    const { width: W, height: H } = input
    const rgb = flattenOnGrey(input.rgba, W, H)
    const gpu = this.device !== 'cpu'
    const cancelled = (): void => {
      if (isCancelled()) throw new Error('cancelled')
    }

    // 1. Mask proposals from every view.
    const views = makeViews(W, H, gpu)
    const pointsPerView = views.map((v) => gridFor(v, v.tile ? (gpu ? 12 : 10) : gpu ? 24 : 20))
    const totalPoints = pointsPerView.reduce((n, p) => n + p.length / 2, 0)
    let donePoints = 0
    const kept: Candidate[] = []
    let fullEmbedding: Record<string, any> | null = null
    const batch = gpu ? 8 : 1
    const batchPoints = new Float32Array(batch * 2)

    for (let vi = 0; vi < views.length; vi++) {
      const view = views[vi]
      const emb = await this.embed(this.cropImage(rgb, W, H, view))
      if (vi === 0) fullEmbedding = emb
      const feeds = this.repeatEmbeddings(emb, batch)
      const pts = pointsPerView[vi]
      const local: Candidate[] = []
      for (let i = 0; i < pts.length / 2; i += batch) {
        cancelled()
        const n = Math.min(batch, pts.length / 2 - i)
        // The last batch is padded with repeats of its final point.
        for (let b = 0; b < batch; b++) {
          const src = Math.min(i + b, pts.length / 2 - 1) * 2
          batchPoints[b * 2] = pts[src]
          batchPoints[b * 2 + 1] = pts[src + 1]
        }
        const out = await this.decodePoints(feeds, batchPoints, batch)
        for (let b = 0; b < n; b++) {
          if (out.obj[b] < 0) continue
          for (let m = 0; m < 3; m++) {
            const iou = out.iou[b * 3 + m]
            if (iou < 0.7) continue
            const cand = candidateFromLogits(out.masks, (b * 3 + m) * LOW * LOW, view, iou, W, H)
            if (cand) addUnique(local, cand, 0.8)
          }
        }
        donePoints += n
        onProgress?.({ stage: 'scan', progress: donePoints / totalPoints, note: `${kept.length + local.length} found` })
      }
      kept.push(...local)
    }
    this.log(`proposals: ${kept.length} from ${views.length} views, ${totalPoints} points, ${Date.now() - started}ms`)

    // 2. Merge the views: the same object seen twice keeps its best mask.
    const tScan = Date.now()
    const coarseScale = 512 / Math.max(W, H)
    for (const c of kept) c.coarse = coarseMask(c, coarseScale)
    kept.sort((a, b) => b.score - a.score)
    const merged: Candidate[] = []
    for (const c of kept) {
      if (!merged.some((k) => coarseIou(k, c) > 0.7)) merged.push(c)
    }

    // 3. Full-resolution cut-outs. Faint marks that barely differ from what
    // surrounds them (watermarks, background texture) are left out.
    onProgress?.({ stage: 'name', progress: 0, note: 'Cutting out' })
    const minArea = Math.max(30, W * H * 0.00012)
    let found: RawSegment[] = []
    for (const c of merged) {
      const seg = rasterize(c, W, H)
      if (!seg || seg.area < minArea) continue
      if (!standsOut(seg, rgb, W, H)) continue
      found.push(seg)
    }

    // 4. Lettering. OCR finds the words; the letters SAM already cut out are
    // joined into one segment per word or line.
    cancelled()
    onProgress?.({ stage: 'name', progress: 0, note: 'Reading text' })
    const full = new this.T.RawImage(new Uint8ClampedArray(rgb), W, H, 3)
    try {
      const texts = await this.findText(full, W, H)
      const pending = texts.map((t) => ({ t, parts: [] as RawSegment[] }))
      found = found.filter((seg) => {
        for (const p of pending) {
          const boxArea = (p.t.x1 - p.t.x0) * (p.t.y1 - p.t.y0)
          if (seg.w * seg.h <= boxArea * 1.3 && insideFraction(seg, p.t) >= 0.75) {
            p.parts.push(seg)
            return false
          }
        }
        return true
      })
      const loose = pending.filter((p) => p.parts.length === 0)
      if (loose.length) {
        // No letters were found for these words, so ask SAM for each box.
        const boxes = new Float32Array(loose.length * 4)
        loose.forEach(({ t }, i) => boxes.set([(t.x0 / W) * 1024, (t.y0 / H) * 1024, (t.x1 / W) * 1024, (t.y1 / H) * 1024], i * 4))
        const out = await this.decodeBoxes(fullEmbedding!, boxes, loose.length)
        loose.forEach((p, i) => {
          let best = 0
          for (let m = 1; m < 3; m++) if (out.iou[i * 3 + m] > out.iou[i * 3 + best]) best = m
          const cand = candidateFromLogits(out.masks, (i * 3 + best) * LOW * LOW, views[0], out.iou[i * 3 + best], W, H, true)
          const seg = cand && rasterize(cand, W, H)
          // A mask that spills far outside its OCR box grabbed something else.
          if (seg && seg.w * seg.h <= (p.t.x1 - p.t.x0) * (p.t.y1 - p.t.y0) * 1.8 && standsOut(seg, rgb, W, H)) p.parts.push(seg)
        })
      }
      for (const p of pending) {
        if (!p.parts.length) continue
        const seg = unionSegments(p.parts)
        seg.kind = 'text'
        seg.label = p.t.text
        found.push(seg)
      }
    } catch (err) {
      this.log(`text pass skipped: ${(err as Error).message}`)
    }
    found.sort((a, b) => b.area - a.area)
    found = found.slice(0, 120)
    const tCut = Date.now()

    // 5. Names. Each region is shown to Florence-2 with some surrounding
    // context, close enough that small things are still legible.
    const unnamed = found.filter((s) => s.kind === 'object')
    // Bigger batches overflow video memory into system RAM, which is slow and heavy.
    const nameBatch = gpu ? 3 : 1
    for (let i = 0; i < unnamed.length; i += nameBatch) {
      cancelled()
      const group = unnamed.slice(i, i + nameBatch)
      const items = group.map((s) => {
        const side = Math.max(s.w, s.h) * 2.2 + 48
        const cx = s.x + s.w / 2, cy = s.y + s.h / 2
        const cw = Math.min(W, Math.max(side, s.w * 1.3)), ch = Math.min(H, Math.max(side, s.h * 1.3))
        const x = Math.round(clamp(cx - cw / 2, 0, W - cw)), y = Math.round(clamp(cy - ch / 2, 0, H - ch))
        const view = { x, y, w: Math.round(cw), h: Math.round(ch) }
        return {
          image: this.cropImage(rgb, W, H, view),
          box: [s.x - x, s.y - y, s.x + s.w - x, s.y + s.h - y] as [number, number, number, number]
        }
      })
      let labels: string[]
      try {
        labels = await this.describe(items)
      } catch (err) {
        this.log(`naming failed: ${(err as Error).message}`)
        labels = group.map(() => '')
      }
      group.forEach((s, j) => (s.label = labels[j] || 'object'))
      onProgress?.({ stage: 'name', progress: Math.min(1, (i + group.length) / unnamed.length), note: `${Math.min(unnamed.length, i + group.length)} of ${unnamed.length}` })
    }

    onProgress?.({ stage: 'finish', progress: 1 })
    this.log(`scan ${tScan - started}ms, cut ${tCut - tScan}ms, name ${Date.now() - tCut}ms; ${merged.length} merged, ${found.length} kept`)
    return { width: W, height: H, segments: found, device: this.device, ms: Date.now() - started }
  }

  private cropImage(rgb: Uint8Array, W: number, H: number, v: { x: number; y: number; w: number; h: number }): any {
    if (v.x === 0 && v.y === 0 && v.w === W && v.h === H) return new this.T.RawImage(new Uint8ClampedArray(rgb), W, H, 3)
    const out = new Uint8ClampedArray(v.w * v.h * 3)
    for (let y = 0; y < v.h; y++) {
      const src = ((v.y + y) * W + v.x) * 3
      out.set(rgb.subarray(src, src + v.w * 3), y * v.w * 3)
    }
    return new this.T.RawImage(out, v.w, v.h, 3)
  }

  private async findText(image: any, W: number, H: number): Promise<{ text: string; x0: number; y0: number; x1: number; y1: number }[]> {
    const task = '<OCR_WITH_REGION>'
    const [raw] = await this.generate([image], [task], 512)
    const parsed = this.florenceProcessor.post_process_generation(raw, task, [W, H])[task] as { labels: string[]; quad_boxes: number[][] }
    const out: { text: string; x0: number; y0: number; x1: number; y1: number }[] = []
    parsed.labels.forEach((label, i) => {
      const q = parsed.quad_boxes[i]
      const text = label.replace(/<[^>]*>/g, '').trim()
      if (!text || !q || q.length < 8) return
      const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]]
      const x0 = clamp(Math.min(...xs), 0, W), x1 = clamp(Math.max(...xs), 0, W)
      const y0 = clamp(Math.min(...ys), 0, H), y1 = clamp(Math.max(...ys), 0, H)
      if (x1 - x0 < 4 || y1 - y0 < 4) return
      out.push({ text, x0, y0, x1, y1 })
    })
    return out
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

let halfTable: Float32Array | null = null

function toFloat32(t: any): Float32Array {
  const d = t.data
  if (d instanceof Float32Array) return d
  // Half-precision outputs arrive as raw uint16 bits (or a Float16Array).
  if (d instanceof Uint16Array) {
    if (!halfTable) {
      halfTable = new Float32Array(65536)
      for (let i = 0; i < 65536; i++) halfTable[i] = halfToFloat(i)
    }
    const out = new Float32Array(d.length)
    for (let i = 0; i < d.length; i++) out[i] = halfTable[d[i]]
    return out
  }
  return new Float32Array(d as ArrayLike<number>)
}

function halfToFloat(h: number): number {
  const s = (h & 0x8000) >> 15, e = (h & 0x7c00) >> 10, f = h & 0x03ff
  if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024)
  if (e === 0x1f) return f ? NaN : (s ? -1 : 1) * Infinity
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024)
}

/** RGBA → RGB, with transparent areas shown on mid grey. */
function flattenOnGrey(rgba: Uint8Array, W: number, H: number): Uint8Array {
  const out = new Uint8Array(W * H * 3)
  for (let i = 0, o = 0; i < W * H * 4; i += 4, o += 3) {
    const a = rgba[i + 3] / 255
    out[o] = rgba[i] * a + 128 * (1 - a)
    out[o + 1] = rgba[i + 1] * a + 128 * (1 - a)
    out[o + 2] = rgba[i + 2] * a + 128 * (1 - a)
  }
  return out
}

/** The whole image, plus overlapping close-ups for small details. */
function makeViews(W: number, H: number, detailed: boolean): View[] {
  const views: View[] = [{ x: 0, y: 0, w: W, h: H, edge: { l: true, t: true, r: true, b: true }, tile: false }]
  if (!detailed || Math.max(W, H) < 384) return views
  const long = Math.max(W, H), short = Math.min(W, H)
  const tiles: { x: number; y: number; w: number; h: number }[] = []
  if (long / short >= 1.8) {
    // A strip of squares along the long side.
    const side = short
    const n = Math.max(2, Math.ceil((long - side * 0.25) / (side * 0.75)))
    for (let i = 0; i < n; i++) {
      const at = Math.round(((long - side) * i) / (n - 1))
      tiles.push(W >= H ? { x: at, y: 0, w: side, h: H } : { x: 0, y: at, w: W, h: side })
    }
  } else {
    const tw = Math.round(W * 0.6), th = Math.round(H * 0.6)
    for (const y of [0, H - th]) for (const x of [0, W - tw]) tiles.push({ x, y, w: tw, h: th })
  }
  for (const t of tiles) {
    views.push({ ...t, edge: { l: t.x === 0, t: t.y === 0, r: t.x + t.w >= W, b: t.y + t.h >= H }, tile: true })
  }
  return views
}

/** A grid of prompt points in the model's 1024×1024 input space. */
function gridFor(view: View, n: number): Float32Array {
  const a = Math.sqrt(view.w / view.h)
  const nx = clamp(Math.round(n * a), 6, 64), ny = clamp(Math.round(n / a), 6, 64)
  const pts = new Float32Array(nx * ny * 2)
  let o = 0
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      pts[o++] = ((i + 0.5) / nx) * 1024
      pts[o++] = ((j + 0.5) / ny) * 1024
    }
  }
  return pts
}

/** Turns one 256×256 logit map into a candidate, or null if it's unusable. */
function candidateFromLogits(
  masks: Float32Array, offset: number, view: View, iou: number, W: number, H: number, lenient = false
): Candidate | null {
  let x0 = LOW, y0 = LOW, x1 = -1, y1 = -1
  let area = 0, inner = 0, outer = 0
  for (let y = 0; y < LOW; y++) {
    const row = offset + y * LOW
    for (let x = 0; x < LOW; x++) {
      const v = masks[row + x]
      if (v > -1) {
        outer++
        if (v > 0) {
          area++
          if (v > 1) inner++
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
      }
    }
  }
  if (area < 4) return null
  const stability = inner / Math.max(1, outer)
  if (!lenient) {
    if (stability < 0.85) return null
    if (area > LOW * LOW * 0.92) return null
    // Something cut off by a tile's inner edge is better seen in another view.
    const e = view.edge
    if ((!e.l && x0 <= 1) || (!e.t && y0 <= 1) || (!e.r && x1 >= LOW - 2) || (!e.b && y1 >= LOW - 2)) return null
  }
  // Keep a one-pixel collar so edges can be interpolated.
  x0 = Math.max(0, x0 - 1)
  y0 = Math.max(0, y0 - 1)
  x1 = Math.min(LOW, x1 + 2)
  y1 = Math.min(LOW, y1 + 2)
  const lw = x1 - x0, lh = y1 - y0
  const logits = new Int8Array(lw * lh)
  for (let y = 0; y < lh; y++) {
    const row = offset + (y0 + y) * LOW + x0
    for (let x = 0; x < lw; x++) logits[y * lw + x] = clamp(Math.round(masks[row + x] * LOGIT_SCALE), -127, 127)
  }
  const sx = view.w / LOW, sy = view.h / LOW
  return {
    view,
    score: iou + stability * 0.5 + (view.tile ? 0.03 : 0),
    lx0: x0, ly0: y0, lx1: x1, ly1: y1,
    logits,
    area,
    bx0: clamp(view.x + (x0 + 1) * sx, 0, W),
    by0: clamp(view.y + (y0 + 1) * sy, 0, H),
    bx1: clamp(view.x + (x1 - 1) * sx, 0, W),
    by1: clamp(view.y + (y1 - 1) * sy, 0, H)
  }
}

/** IoU of two candidates from the same view, on the low-res grid. */
function localIou(a: Candidate, b: Candidate): number {
  const x0 = Math.max(a.lx0, b.lx0), y0 = Math.max(a.ly0, b.ly0)
  const x1 = Math.min(a.lx1, b.lx1), y1 = Math.min(a.ly1, b.ly1)
  if (x1 <= x0 || y1 <= y0) return 0
  const aw = a.lx1 - a.lx0, bw = b.lx1 - b.lx0
  let inter = 0
  for (let y = y0; y < y1; y++) {
    const ar = (y - a.ly0) * aw - a.lx0, br = (y - b.ly0) * bw - b.lx0
    for (let x = x0; x < x1; x++) if (a.logits[ar + x] > 0 && b.logits[br + x] > 0) inter++
  }
  return inter / (a.area + b.area - inter)
}

/** Adds `c` unless it duplicates a kept candidate (the better one survives). */
function addUnique(list: Candidate[], c: Candidate, threshold: number): void {
  for (let i = 0; i < list.length; i++) {
    const k = list[i]
    // Cheap rejection: very different sizes can't overlap that much.
    if (k.area < c.area * threshold || c.area < k.area * threshold) continue
    if (localIou(k, c) > threshold) {
      if (c.score > k.score) list[i] = c
      return
    }
  }
  list.push(c)
}

function sampleLogit(c: Candidate, lx: number, ly: number): number {
  // lx, ly are low-res pixel-centre coordinates inside the view.
  const lw = c.lx1 - c.lx0, lh = c.ly1 - c.ly0
  const fx = lx - 0.5 - c.lx0, fy = ly - 0.5 - c.ly0
  const x0 = Math.floor(fx), y0 = Math.floor(fy)
  const tx = fx - x0, ty = fy - y0
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= lw || y >= lh ? -127 : c.logits[y * lw + x])
  const top = at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx
  const bottom = at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx
  return top * (1 - ty) + bottom * ty
}

/** A small binary mask on a grid shared by every view. */
function coarseMask(c: Candidate, scale: number): NonNullable<Candidate['coarse']> {
  const x0 = Math.floor(c.bx0 * scale), y0 = Math.floor(c.by0 * scale)
  const w = Math.max(1, Math.ceil(c.bx1 * scale) - x0), h = Math.max(1, Math.ceil(c.by1 * scale) - y0)
  const bits = new Uint8Array(w * h)
  const v = c.view
  let area = 0
  for (let y = 0; y < h; y++) {
    const ly = (((y0 + y + 0.5) / scale - v.y) / v.h) * LOW
    for (let x = 0; x < w; x++) {
      const lx = (((x0 + x + 0.5) / scale - v.x) / v.w) * LOW
      if (sampleLogit(c, lx, ly) > 0) {
        bits[y * w + x] = 1
        area++
      }
    }
  }
  return { x0, y0, w, h, bits, area }
}

function coarseIou(a: Candidate, b: Candidate): number {
  const A = a.coarse!, B = b.coarse!
  const x0 = Math.max(A.x0, B.x0), y0 = Math.max(A.y0, B.y0)
  const x1 = Math.min(A.x0 + A.w, B.x0 + B.w), y1 = Math.min(A.y0 + A.h, B.y0 + B.h)
  if (x1 <= x0 || y1 <= y0) return 0
  let inter = 0
  for (let y = y0; y < y1; y++) {
    const ar = (y - A.y0) * A.w - A.x0, br = (y - B.y0) * B.w - B.x0
    for (let x = x0; x < x1; x++) inter += A.bits[ar + x] & B.bits[br + x]
  }
  const union = A.area + B.area - inter
  return union ? inter / union : 0
}

/** Renders a candidate at image resolution with soft, anti-aliased edges. */
function rasterize(c: Candidate, W: number, H: number): RawSegment | null {
  const v = c.view
  const px0 = clamp(Math.floor(c.bx0) - 2, 0, W), py0 = clamp(Math.floor(c.by0) - 2, 0, H)
  const px1 = clamp(Math.ceil(c.bx1) + 2, 0, W), py1 = clamp(Math.ceil(c.by1) + 2, 0, H)
  const w = px1 - px0, h = py1 - py0
  if (w < 1 || h < 1) return null
  const alpha = new Uint8Array(w * h)
  // Sharper when the mask is magnified a lot, so edges stay about a pixel wide.
  const gain = (0.9 * Math.max(1, Math.min(v.w, v.h) / LOW)) / LOGIT_SCALE
  let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0
  for (let y = 0; y < h; y++) {
    const ly = ((py0 + y + 0.5 - v.y) / v.h) * LOW
    for (let x = 0; x < w; x++) {
      const lx = ((px0 + x + 0.5 - v.x) / v.w) * LOW
      const a = clamp(Math.round((0.5 + sampleLogit(c, lx, ly) * gain) * 255), 0, 255)
      if (a > 0) {
        alpha[y * w + x] = a
        if (a > 127) area++
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  if (area < 1) return null
  // Trim to the pixels actually covered.
  const tw = x1 - x0 + 1, th = y1 - y0 + 1
  const trimmed = new Uint8Array(tw * th)
  for (let y = 0; y < th; y++) trimmed.set(alpha.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + tw), y * tw)
  return {
    label: '',
    kind: 'object',
    score: c.score,
    x: px0 + x0, y: py0 + y0, w: tw, h: th,
    alpha: trimmed,
    area
  }
}

/** Share of a segment's covered pixels that fall inside a box. */
function insideFraction(seg: RawSegment, box: { x0: number; y0: number; x1: number; y1: number }): number {
  // Words are boxed tightly, so allow a small margin.
  const m = Math.max(2, (box.y1 - box.y0) * 0.12)
  let inside = 0, total = 0
  for (let y = 0; y < seg.h; y++) {
    const py = seg.y + y + 0.5
    const rowIn = py >= box.y0 - m && py <= box.y1 + m
    for (let x = 0; x < seg.w; x++) {
      if (seg.alpha[y * seg.w + x] <= 127) continue
      total++
      const px = seg.x + x + 0.5
      if (rowIn && px >= box.x0 - m && px <= box.x1 + m) inside++
    }
  }
  return total ? inside / total : 0
}

function unionSegments(parts: RawSegment[]): RawSegment {
  const x0 = Math.min(...parts.map((p) => p.x)), y0 = Math.min(...parts.map((p) => p.y))
  const x1 = Math.max(...parts.map((p) => p.x + p.w)), y1 = Math.max(...parts.map((p) => p.y + p.h))
  const w = x1 - x0, h = y1 - y0
  const alpha = new Uint8Array(w * h)
  for (const p of parts) {
    for (let y = 0; y < p.h; y++) {
      const row = (p.y - y0 + y) * w + (p.x - x0)
      for (let x = 0; x < p.w; x++) {
        const a = p.alpha[y * p.w + x]
        if (a > alpha[row + x]) alpha[row + x] = a
      }
    }
  }
  let area = 0
  for (let i = 0; i < alpha.length; i++) if (alpha[i] > 127) area++
  return { label: '', kind: 'object', score: Math.max(...parts.map((p) => p.score)), x: x0, y: y0, w, h, alpha, area }
}

/**
 * Whether a segment is visibly different from its surroundings: either its
 * colour differs from the pixels around it, or it has detail inside. The
 * surroundings are summarised by their median, so a bright neighbour doesn't
 * make a faint mark look distinct.
 */
function standsOut(seg: RawSegment, rgb: Uint8Array, W: number, H: number): boolean {
  const pad = Math.max(3, Math.round(Math.min(seg.w, seg.h) * 0.15))
  const x0 = Math.max(0, seg.x - pad), y0 = Math.max(0, seg.y - pad)
  const x1 = Math.min(W, seg.x + seg.w + pad), y1 = Math.min(H, seg.y + seg.h + pad)
  const inSum = [0, 0, 0]
  const ring = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)]
  let inN = 0, outN = 0, lumSum = 0, lumSq = 0
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const sx = x - seg.x, sy = y - seg.y
      const a = sx >= 0 && sy >= 0 && sx < seg.w && sy < seg.h ? seg.alpha[sy * seg.w + sx] : 0
      const o = (y * W + x) * 3
      if (a > 200) {
        inSum[0] += rgb[o]
        inSum[1] += rgb[o + 1]
        inSum[2] += rgb[o + 2]
        const lum = rgb[o] * 0.3 + rgb[o + 1] * 0.59 + rgb[o + 2] * 0.11
        lumSum += lum
        lumSq += lum * lum
        inN++
      } else if (a < 8) {
        ring[0][rgb[o]]++
        ring[1][rgb[o + 1]]++
        ring[2][rgb[o + 2]]++
        outN++
      }
    }
  }
  if (!inN) return false
  if (!outN) return true
  const median = (hist: Uint32Array): number => {
    let seen = 0
    for (let v = 0; v < 256; v++) {
      seen += hist[v]
      if (seen * 2 >= outN) return v
    }
    return 255
  }
  const dist = Math.hypot(inSum[0] / inN - median(ring[0]), inSum[1] / inN - median(ring[1]), inSum[2] / inN - median(ring[2]))
  const std = Math.sqrt(Math.max(0, lumSq / inN - (lumSum / inN) ** 2))
  return dist >= 30 || std >= 14
}

function cleanLabel(raw: string): string {
  let s = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  s = s.replace(/^(a|an|the)\s+/, '').replace(/[.。]+$/, '')
  if (!s || s === 'unanswerable') return ''
  const words = s.split(' ')
  return words.length > 6 ? words.slice(0, 6).join(' ') : s
}
