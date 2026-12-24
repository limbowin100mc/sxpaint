// Painted pictures for 3D paint layers. A layer names its picture by a
// content hash, so undo snapshots (plain JSON of the objects) stay small and a
// picture painted once is stored once. A saved scene carries the pictures its
// layers use (SceneData.pictures), as PNG data URLs.
//
// Each picture also has a canvas: the decoded pixels, which painting draws
// into and the compositor reads. A picture opened from a file decodes in the
// background; listeners hear when it is in, so layers can draw again.

import { hop } from './slices'

const urls = new Map<string, string>()
const canvases = new Map<string, HTMLCanvasElement>()
const decoding = new Map<string, Promise<void>>()
const listeners = new Set<(id: string) => void>()

/** Calls `fn` with a picture's id whenever one finishes decoding. */
export function onPictureReady(fn: (id: string) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function hashText(s: string): string {
  let h1 = 2166136261, h2 = 0x9e3779b9
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 16777619)
    h2 = Math.imul(h2 ^ c, 2246822519)
  }
  return `p${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}${s.length.toString(36)}`
}

/** Pictures larger than this are turned into PNGs in the background: at 4096 px that takes half a second, once a stroke. */
const ENCODE_NOW = 1024 * 1024

/** Stores a painted canvas and returns its id. The same pixels always get the same id. */
export function addPictureCanvas(canvas: HTMLCanvasElement): string {
  if (canvas.width * canvas.height > ENCODE_NOW) {
    const steps = largeId(canvas)
    for (;;) {
      const s = steps.next()
      if (s.done) return addLarge(canvas, s.value)
    }
  }
  const url = canvas.toDataURL('image/png')
  const id = hashText(url)
  if (!urls.has(id)) urls.set(id, url)
  // The canvas is the painter's working copy: keep a frozen copy under this id.
  if (!canvases.has(id)) canvases.set(id, copyCanvas(canvas))
  return id
}

/** addPictureCanvas a strip at a time, so the window can answer in between. Nothing may draw on the canvas meanwhile. */
export async function addPictureSoon(canvas: HTMLCanvasElement): Promise<string> {
  if (canvas.width * canvas.height <= ENCODE_NOW) return addPictureCanvas(canvas)
  const steps = largeId(canvas)
  for (;;) {
    const s = steps.next()
    if (s.done) return addLarge(canvas, s.value)
    await hop()
  }
}

function* largeId(canvas: HTMLCanvasElement): Generator<void, string> {
  const { width: w, height: h } = canvas
  const ctx = canvas.getContext('2d')!
  let h1 = 2166136261, h2 = 0x9e3779b9
  // A band at a time, so a large picture is never copied whole.
  for (let y = 0; y < h; y += 256) {
    const px = new Uint32Array(ctx.getImageData(0, y, w, Math.min(256, h - y)).data.buffer)
    for (let i = 0; i < px.length; i++) {
      h1 = Math.imul(h1 ^ px[i], 16777619)
      h2 = Math.imul(h2 ^ px[i], 2246822519) ^ (h2 >>> 15)
    }
    yield
  }
  return `q${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}${w.toString(36)}x${h.toString(36)}`
}

function addLarge(canvas: HTMLCanvasElement, id: string): string {
  if (urls.has(id) || canvases.has(id)) return id
  const own = copyCanvas(canvas)
  canvases.set(id, own)
  own.toBlob((blob) => {
    if (!blob || urls.has(id)) return
    const r = new FileReader()
    r.onload = () => {
      if (!urls.has(id)) urls.set(id, r.result as string)
      trimLarge()
    }
    r.readAsDataURL(blob)
  }, 'image/png')
  return id
}

/** Decoded pixels of large pictures kept at hand, bytes. Every undo step of a 4096 px layer is another 64 MB. */
const LARGE_BYTES = 1024 * 1048576

/** Lets go of the pixels of the large pictures used longest ago; their PNGs stay, and decode again when needed. */
function trimLarge(): void {
  let sum = 0
  for (const c of canvases.values()) if (c.width * c.height > ENCODE_NOW) sum += c.width * c.height * 4
  for (const [id, c] of canvases) {
    if (sum <= LARGE_BYTES) return
    if (c.width * c.height <= ENCODE_NOW || !urls.has(id)) continue
    canvases.delete(id)
    sum -= c.width * c.height * 4
  }
}

export function hasPicture(id: string | undefined): boolean {
  return !!id && (urls.has(id) || canvases.has(id))
}

export function pictureUrl(id: string): string | undefined {
  const known = urls.get(id)
  if (known) return known
  const url = canvases.get(id)?.toDataURL('image/png')
  if (url) urls.set(id, url)
  return url
}

/** The picture's pixels, or null while it is still decoding (or unknown). */
export function pictureCanvas(id: string | undefined): HTMLCanvasElement | null {
  if (!id) return null
  const known = canvases.get(id)
  if (known) {
    if (known.width * known.height > ENCODE_NOW) {
      // Used again: last to go.
      canvases.delete(id)
      canvases.set(id, known)
    }
    return known
  }
  const url = urls.get(id)
  if (url && !decoding.has(id)) {
    decoding.set(
      id,
      new Promise<void>((done) => {
        const img = new Image()
        img.onload = () => {
          const c = document.createElement('canvas')
          c.width = img.naturalWidth
          c.height = img.naturalHeight
          c.getContext('2d')!.drawImage(img, 0, 0)
          canvases.set(id, c)
          decoding.delete(id)
          done()
          for (const fn of listeners) fn(id)
        }
        img.onerror = () => {
          decoding.delete(id)
          done()
        }
        img.src = url
      })
    )
  }
  return null
}

const works = new Set<Promise<unknown>>()

/** Work that makes pictures in the background (compositing large paint), for picturesReady to wait for. */
export function trackPictures(work: Promise<unknown>): void {
  works.add(work)
  void work.finally(() => works.delete(work))
}

/** Waits until every picture that started decoding is in and every composite is done, so a render never misses one. */
export async function picturesReady(): Promise<void> {
  // A picture that has come in can start a composite, and a composite can ask for pictures.
  while (decoding.size || works.size) await Promise.all([...decoding.values(), ...works])
}

/** Gets the pixels of these pictures at hand (a large one used long ago has to decode again) and waits for them. */
export async function needPictures(names: Iterable<string | undefined>): Promise<void> {
  const asked = [...names].flatMap((x) => x?.split(',') ?? []).filter((id) => id && !pictureCanvas(id)).map((id) => decoding.get(id))
  await Promise.all(asked)
}

export function copyCanvas(src: HTMLCanvasElement, size?: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = size ?? src.width
  c.height = size ?? src.height
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, 0, 0, c.width, c.height)
  return c
}

/** The pictures `ids` name, ready to save. Unknown ids are left out. */
export function savePictures(ids: Iterable<string>): Record<string, string> {
  const out: Record<string, string> = {}
  // A layer over texture tiles names one picture per tile (tiles.ts).
  for (const id of [...ids].flatMap((x) => x.split(','))) {
    const url = id ? pictureUrl(id) : undefined
    if (url) out[id] = url
  }
  return out
}

/** Puts saved pictures back under their saved ids and starts decoding them. Damaged entries are skipped. */
export function loadPictures(saved: unknown): void {
  if (!saved || typeof saved !== 'object') return
  for (const [id, url] of Object.entries(saved as Record<string, unknown>)) {
    if (urls.has(id) || typeof url !== 'string' || !url.startsWith('data:image/')) continue
    urls.set(id, url)
    pictureCanvas(id)
  }
}

/** A picture as a PNG data URL. A large one is encoded off the window's own thread. */
export async function pngUrl(canvas: HTMLCanvasElement): Promise<string> {
  if (canvas.width <= 1024) return canvas.toDataURL('image/png')
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
  if (!blob) throw new Error('Could not encode the map as PNG.')
  return new Promise((ok, no) => {
    const r = new FileReader()
    r.onload = () => ok(r.result as string)
    r.onerror = () => no(new Error('Could not encode the map as PNG.'))
    r.readAsDataURL(blob)
  })
}
