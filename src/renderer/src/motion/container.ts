// Writes encoded pictures and sound into WebM and MP4 files, each frame with
// the time it was given. Pure bytes in, bytes out.

export interface Chunk {
  data: Uint8Array
  key: boolean
  /** Seconds. */
  at: number
  length: number
}

export interface Colour {
  /** Code points of ITU-T H.273. */
  primaries: number
  transfer: number
  matrix: number
  full: boolean
}

export interface VideoTrack {
  codec: 'vp9' | 'vp8' | 'avc'
  width: number
  height: number
  fps: number
  chunks: Chunk[]
  /** H.264's settings record (avcC). */
  description?: Uint8Array
  colour?: Colour
}

export interface AudioTrack {
  codec: 'opus' | 'aac'
  rate: number
  channels: number
  chunks: Chunk[]
  /** Opus's header, or AAC's settings. */
  description: Uint8Array
  /** Samples the encoder puts before the sound; players leave them out. */
  skip: number
  /** Samples of real sound. */
  samples: number
}

const latin = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0))

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** Whole numbers, most significant byte first. */
function be(n: number, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes)
  for (let i = bytes - 1, v = n; i >= 0; i--) {
    out[i] = v % 256
    v = Math.floor(v / 256)
  }
  return out
}

function f64(n: number): Uint8Array {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setFloat64(0, n)
  return b
}

const end = (chunks: Chunk[]): number => (chunks.length ? chunks[chunks.length - 1].at + chunks[chunks.length - 1].length : 0)

// ── WebM ──────────────────────────────────────────────────────────────────

/** An EBML element. Sizes of 8 bytes are fixed, so places in the file can be worked out first. */
function el(id: number, body: Uint8Array | Uint8Array[]): Uint8Array {
  const b = Array.isArray(body) ? join(body) : body
  let n = 1
  while (b.length >= 2 ** (7 * n) - 1) n++
  const size = be(b.length, n)
  size[0] |= 0x80 >> (n - 1)
  return join([be(id, id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1), size, b])
}
const num = (id: number, n: number): Uint8Array => {
  let bytes = 1
  while (n >= 2 ** (8 * bytes)) bytes++
  return el(id, be(n, bytes))
}
const real = (id: number, n: number): Uint8Array => el(id, f64(n))
const text = (id: number, s: string): Uint8Array => el(id, latin(s))

/** Milliseconds. Rounded down, so a player asked for a frame's own time shows that frame. */
const ms = (s: number): number => Math.floor(s * 1000 + 1e-6)

export function writeWebm(video: VideoTrack, audio: AudioTrack | null): Uint8Array<ArrayBuffer> {
  if (audio && audio.codec !== 'opus') throw new Error('WebM sound is Opus.')
  const delay = audio ? Math.round((audio.skip / 48000) * 1e9) : 0
  const c = video.colour
  const tracks = el(0x1654ae6b, [
    el(0xae, [
      num(0xd7, 1), num(0x73c5, 1), num(0x83, 1), num(0x9c, 0), text(0x86, video.codec === 'vp8' ? 'V_VP8' : 'V_VP9'), num(0x23e383, Math.round(1e9 / video.fps)),
      el(0xe0, [
        num(0xb0, video.width), num(0xba, video.height),
        ...(c ? [el(0x55b0, [num(0x55b1, c.matrix), num(0x55b9, c.full ? 2 : 1), num(0x55ba, c.transfer), num(0x55bb, c.primaries)])] : [])
      ])
    ]),
    ...(audio
      ? [el(0xae, [
          num(0xd7, 2), num(0x73c5, 2), num(0x83, 2), num(0x9c, 0), text(0x86, 'A_OPUS'), el(0x63a2, audio.description), num(0x56aa, delay), num(0x56bb, 80_000_000),
          el(0xe1, [real(0xb5, 48000), num(0x9f, audio.channels)])
        ])]
      : [])
  ])
  const length = Math.max(end(video.chunks), audio ? audio.samples / audio.rate : 0)
  const info = el(0x1549a966, [num(0x2ad7b1, 1_000_000), real(0x4489, length * 1000), text(0x4d80, 'sxpaint'), text(0x5741, 'sxpaint')])

  // Sound comes before the picture it is heard with. A cluster starts at every key frame.
  const all = [...video.chunks.map((k) => ({ k, track: 1 })), ...(audio?.chunks.map((k) => ({ k, track: 2 })) ?? [])].sort((a, b) => a.k.at - b.k.at || b.track - a.track)
  const clusters: { at: number; blocks: Uint8Array[]; picture: boolean }[] = []
  for (const { k, track } of all) {
    const t = ms(k.at)
    let now = clusters[clusters.length - 1]
    if (!now || t - now.at > 30000 || (track === 1 && k.key && now.picture)) clusters.push((now = { at: t, blocks: [], picture: false }))
    if (track === 1) now.picture = true
    now.blocks.push(el(0xa3, [Uint8Array.of(0x80 | track), be(t - now.at, 2), Uint8Array.of(k.key ? 0x80 : 0), k.data]))
  }
  const bodies = clusters.map((x) => el(0x1f43b675, [num(0xe7, x.at), ...x.blocks]))
  const cuesFor = (from: number): Uint8Array => {
    let at = from
    return el(0x1c53bb6b, bodies.flatMap((b, i) => {
      const p = at
      at += b.length
      return clusters[i].picture ? [el(0xbb, [num(0xb3, clusters[i].at), el(0xb7, [num(0xf7, 1), el(0xf1, be(p, 8))])])] : []
    }))
  }
  // The index stands before the pictures: positions have a fixed size, so its own length is known.
  const seekFor = (cues: number): Uint8Array =>
    el(0x114d9b74, ([[0x1549a966, 0], [0x1654ae6b, info.length], [0x1c53bb6b, cues]] as const).map(([id, p]) => el(0x4dbb, [el(0x53ab, be(id, 4)), el(0x53ac, be(p, 8))])))
  const head = seekFor(0).length, at = head + info.length + tracks.length
  const seek = el(0x114d9b74, ([[0x1549a966, head], [0x1654ae6b, head + info.length], [0x1c53bb6b, at]] as const).map(([id, p]) => el(0x4dbb, [el(0x53ab, be(id, 4)), el(0x53ac, be(p, 8))])))
  const cues = cuesFor(at + cuesFor(0).length)
  return join([
    el(0x1a45dfa3, [num(0x4286, 1), num(0x42f7, 1), num(0x42f2, 4), num(0x42f3, 8), text(0x4282, 'webm'), num(0x4287, 4), num(0x4285, 2)]),
    el(0x18538067, [seek, info, tracks, cues, ...bodies])
  ])
}

// ── MP4 ───────────────────────────────────────────────────────────────────

const box = (type: string, ...body: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const size = body.reduce((n, b) => n + b.length, 8)
  return join([be(size, 4), latin(type), ...body])
}
const full = (type: string, version: number, flags: number, ...body: Uint8Array[]): Uint8Array => box(type, be(version, 1), be(flags, 3), ...body)
const u32 = (n: number): Uint8Array => be(n, 4)
const u16 = (n: number): Uint8Array => be(n, 2)
const zeros = (n: number): Uint8Array => new Uint8Array(n)
const MATRIX = join([u32(0x10000), zeros(12), u32(0x10000), zeros(12), u32(0x40000000)])

/** A descriptor of MPEG-4 systems, as AAC's settings are wrapped in. */
const desc = (tag: number, ...body: Uint8Array[]): Uint8Array => {
  const b = join(body)
  return join([Uint8Array.of(tag, 0x80, 0x80, 0x80 | (b.length >> 7), b.length & 0x7f), b])
}

/** Equal neighbours counted together. */
function runs(list: number[]): [count: number, value: number][] {
  const out: [number, number][] = []
  for (const v of list) {
    const last = out[out.length - 1]
    if (last && last[1] === v) last[0]++
    else out.push([1, v])
  }
  return out
}

/** The film's own clock, parts of a second. */
const MOVIE = 1000

export function writeMp4(video: VideoTrack, audio: AudioTrack | null): Uint8Array<ArrayBuffer> {
  if (video.codec !== 'avc' || !video.description) throw new Error('MP4 pictures are H.264.')
  const { width, height } = video
  const clock = Math.round(video.fps * 1000), sound = audio ? (audio.codec === 'opus' ? 48000 : audio.rate) : 0
  const lengths = [end(video.chunks), audio ? audio.samples / audio.rate : 0]
  const c = video.colour

  const avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x480000), u32(0x480000), zeros(4), u16(1), zeros(32), u16(24), u16(0xffff), box('avcC', video.description),
    ...(c ? [box('colr', latin('nclx'), u16(c.primaries), u16(c.transfer), u16(c.matrix), be(c.full ? 0x80 : 0, 1))] : []))
  const soundBox = (a: AudioTrack): Uint8Array => {
    const base = [zeros(6), u16(1), zeros(8), u16(a.channels), u16(16), zeros(4), u32(sound * 65536)]
    if (a.codec === 'aac') {
      return box('mp4a', ...base, full('esds', 0, 0, desc(3, u16(2), be(0, 1), desc(4, Uint8Array.of(0x40, 0x15), zeros(3), u32(0), u32(0), desc(5, a.description)), desc(6, Uint8Array.of(2)))))
    }
    // The Opus header's numbers, the other way round.
    const d = new DataView(a.description.buffer, a.description.byteOffset)
    return box('Opus', ...base, box('dOps', be(0, 1), be(a.channels, 1), u16(d.getUint16(10, true)), u32(d.getUint32(12, true)), u16(d.getUint16(16, true)), be(0, 1)))
  }

  const tracks = [
    { id: 1, chunks: video.chunks, clock, skip: 0, seconds: lengths[0], entry: avc1, handler: 'vide', head: full('vmhd', 0, 1, zeros(8)) },
    ...(audio ? [{ id: 2, chunks: audio.chunks, clock: sound, skip: audio.skip, seconds: lengths[1], entry: soundBox(audio), handler: 'soun', head: full('smhd', 0, 0, zeros(4)) }] : [])
  ]
  // Half a second of pictures, then the sound for it, and so on: a player reads both without jumping about.
  const pieces: { track: number; chunks: Chunk[] }[] = []
  const next = tracks.map(() => 0)
  for (let until = 0.5; tracks.some((t, i) => next[i] < t.chunks.length); until += 0.5) {
    tracks.forEach((t, i) => {
      const from = next[i]
      while (next[i] < t.chunks.length && t.chunks[next[i]].at < until) next[i]++
      if (next[i] > from) pieces.push({ track: i, chunks: t.chunks.slice(from, next[i]) })
    })
  }

  const moovFor = (start: number): Uint8Array => {
    const places: number[][] = tracks.map(() => [])
    let at = start
    for (const p of pieces) {
      places[p.track].push(at)
      at += p.chunks.reduce((n, k) => n + k.data.length, 0)
    }
    const traks = tracks.map((t, i) => {
      // Each frame lasts until the next one begins, so rounding never adds up.
      const starts = t.chunks.map((k) => Math.round(k.at * t.clock))
      const total = Math.round(end(t.chunks) * t.clock)
      const lasts = starts.map((s, k) => (starts[k + 1] ?? total) - s)
      const perPiece = pieces.filter((p) => p.track === i).map((p) => p.chunks.length)
      const stsc: [number, number][] = []
      perPiece.forEach((n, k) => {
        if (!stsc.length || stsc[stsc.length - 1][1] !== n) stsc.push([k + 1, n])
      })
      const keys = t.chunks.flatMap((k, n) => (k.key ? [n + 1] : []))
      const stts = runs(lasts)
      const stbl = box('stbl',
        full('stsd', 0, 0, u32(1), t.entry),
        full('stts', 0, 0, u32(stts.length), ...stts.flatMap(([n, v]) => [u32(n), u32(v)])),
        ...(keys.length < t.chunks.length ? [full('stss', 0, 0, u32(keys.length), ...keys.map(u32))] : []),
        full('stsc', 0, 0, u32(stsc.length), ...stsc.flatMap(([first, n]) => [u32(first), u32(n), u32(1)])),
        full('stsz', 0, 0, u32(0), u32(t.chunks.length), ...t.chunks.map((k) => u32(k.data.length))),
        full('stco', 0, 0, u32(places[i].length), ...places[i].map(u32)))
      const picture = t.handler === 'vide'
      return box('trak',
        full('tkhd', 0, 3, zeros(8), u32(t.id), zeros(4), u32(Math.round(t.seconds * MOVIE)), zeros(8), u16(0), u16(0), u16(picture ? 0 : 0x100), u16(0), MATRIX, u32(picture ? width * 65536 : 0), u32(picture ? height * 65536 : 0)),
        ...(picture ? [] : [box('edts', full('elst', 0, 0, u32(1), u32(Math.round(t.seconds * MOVIE)), u32(t.skip), u32(0x10000)))]),
        box('mdia',
          full('mdhd', 0, 0, zeros(8), u32(t.clock), u32(total), u16(0x55c4), u16(0)),
          full('hdlr', 0, 0, zeros(4), latin(t.handler), zeros(12), latin('sxpaint\0')),
          box('minf', t.head, box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))), stbl)))
    })
    return box('moov', full('mvhd', 0, 0, zeros(8), u32(MOVIE), u32(Math.round(Math.max(...lengths) * MOVIE)), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(tracks.length + 1)), ...traks)
  }
  const ftyp = box('ftyp', latin('isom'), u32(0x200), latin('isomiso2avc1mp41'))
  const data = pieces.flatMap((p) => p.chunks.map((k) => k.data)), size = data.reduce((n, d) => n + d.length, 8)
  const moov = moovFor(0).length, start = ftyp.length + moov + 8
  if (start + size > 0xffffffff) throw new Error('That video is over 4 GB. Export a shorter part or a smaller size.')
  return join([ftyp, moovFor(start), u32(size), latin('mdat'), ...data])
}
