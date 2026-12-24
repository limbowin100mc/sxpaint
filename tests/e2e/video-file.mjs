// Reads a WebM or MP4 file without a player: which frame is stamped with
// which time, straight from the container, so a test can tell a wrong file
// from a wrong player.

/** One EBML number. `keep`: with its length marker, as ids are written. */
function vint(b, p, keep) {
  let len = 1
  while (len <= 8 && !(b[p] & (0x80 >> (len - 1)))) len++
  let v = keep ? b[p] : b[p] & (0xff >> len), unknown = !keep && v === 0xff >> len
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[p + i]
    unknown &&= b[p + i] === 0xff
  }
  return { v, len, unknown }
}
const uint = (b) => b.reduce((a, x) => a * 256 + x, 0)

/** { tracks: { id: { codec, private } }, blocks: [{ track, time (s), key, data }], duration, cues } */
export function readWebm(buf) {
  const out = { tracks: {}, blocks: [], duration: null, cues: 0 }
  let scale = 1e6, cluster = 0
  const walk = (from, to, track) => {
    let p = from
    while (p < to) {
      const id = vint(buf, p, true), size = vint(buf, p + id.len, false), at = p + id.len + size.len
      const end = size.unknown ? to : Math.min(to, at + size.v), body = buf.subarray(at, end)
      if ([0x18538067, 0x1549a966, 0x1654ae6b, 0x1c53bb6b].includes(id.v)) walk(at, end, track)
      else if (id.v === 0xa0) {
        // A block in a group says it needs another one by naming it.
        const group = {}
        walk(at, end, group)
        out.blocks.at(-1).key = !group.needs
      } else if (id.v === 0xfb) track.needs = true
      else if (id.v === 0x1f43b675) {
        // Recorded clusters have no size: they run until the next one, which is read from inside.
        walk(at, end, track)
      } else if (id.v === 0xae) {
        const t = {}
        walk(at, end, t)
        out.tracks[t.id] = t
      } else if (id.v === 0xd7) track.id = uint(body)
      else if (id.v === 0x86) track.codec = body.toString('latin1')
      else if (id.v === 0x63a2) track.private = body
      else if (id.v === 0x2ad7b1) scale = uint(body)
      else if (id.v === 0x4489) out.duration = body.length === 4 ? body.readFloatBE(0) : body.readDoubleBE(0)
      else if (id.v === 0xe7) cluster = uint(body)
      else if (id.v === 0xbb) out.cues++
      else if (id.v === 0xa3 || id.v === 0xa1) {
        const t = vint(body, 0, false)
        out.blocks.push({ track: t.v, time: ((cluster + body.readInt16BE(t.len)) * scale) / 1e9, key: !!(body[t.len + 2] & 0x80), data: body.subarray(t.len + 3) })
      }
      p = end
    }
  }
  walk(0, buf.length, null)
  if (out.duration !== null) out.duration = (out.duration * scale) / 1e9
  return out
}

/** The video track of an MP4 the same way, and every track's codec and edit. */
export function readMp4(buf) {
  const boxes = (from, to) => {
    const list = []
    for (let p = from; p < to; ) {
      let size = buf.readUInt32BE(p), head = 8
      if (size === 1) {
        size = Number(buf.readBigUInt64BE(p + 8))
        head = 16
      }
      if (!size) size = to - p
      list.push({ type: buf.toString('latin1', p + 4, p + 8), from: p + head, to: p + size })
      p += size
    }
    return list
  }
  const find = (box, ...path) => path.reduce((b, type) => b && boxes(b.from, b.to).find((x) => x.type === type), box)
  const top = boxes(0, buf.length), moov = top.find((b) => b.type === 'moov')
  const order = top.map((b) => b.type)
  if (!find(moov, 'trak', 'mdia', 'minf', 'stbl', 'stsz') || top.some((b) => b.type === 'moof')) return { fragmented: true, order }
  const tracks = boxes(moov.from, moov.to).filter((b) => b.type === 'trak').map((trak) => {
    const mdhd = find(trak, 'mdia', 'mdhd'), stbl = find(trak, 'mdia', 'minf', 'stbl'), at = (t) => find(stbl, t)?.from
    const scale = buf.readUInt32BE(mdhd.from + 12), stsd = at('stsd'), n = buf.readUInt32BE(at('stsz') + 8)
    const sizes = Array.from({ length: n }, (_, i) => buf.readUInt32BE(at('stsz') + 12 + i * 4))
    const deltas = [], stts = at('stts')
    for (let i = 0; i < buf.readUInt32BE(stts + 4); i++) for (let k = 0; k < buf.readUInt32BE(stts + 8 + i * 8); k++) deltas.push(buf.readUInt32BE(stts + 12 + i * 8))
    const stss = at('stss'), keys = stss ? new Set(Array.from({ length: buf.readUInt32BE(stss + 4) }, (_, i) => buf.readUInt32BE(stss + 8 + i * 4))) : null
    const stsc = at('stsc'), stco = at('stco'), runs = Array.from({ length: buf.readUInt32BE(stsc + 4) }, (_, i) => [buf.readUInt32BE(stsc + 8 + i * 12), buf.readUInt32BE(stsc + 12 + i * 12)])
    const samples = []
    let i = 0, t = 0
    for (let c = 1; c <= buf.readUInt32BE(stco + 4); c++) {
      let p = buf.readUInt32BE(stco + 4 + c * 4)
      for (let k = runs.filter((r) => r[0] <= c).at(-1)[1]; k > 0 && i < n; k--, i++) {
        samples.push({ time: t / scale, key: !keys || keys.has(i + 1), data: buf.subarray(p, p + sizes[i]) })
        p += sizes[i]
        t += deltas[i]
      }
    }
    const elst = find(trak, 'edts', 'elst')?.from
    return { codec: buf.toString('latin1', stsd + 12, stsd + 16), length: t / scale, skip: elst ? buf.readInt32BE(elst + 12) / scale : 0, samples }
  })
  return { order, tracks }
}

/** Runs in the page: decodes a file's VP9 or VP8 frames and gives each one's middle colour. */
export const COLOURS_JS = `async (codec, frames) => {
  const out = [], c = document.createElement('canvas')
  c.width = 16; c.height = 9
  const x = c.getContext('2d', { willReadFrequently: true })
  const d = new VideoDecoder({ output: (f) => { x.drawImage(f, 0, 0, 16, 9); out.push({ time: f.timestamp / 1e6, rgb: [...x.getImageData(8, 4, 1, 1).data].slice(0, 3) }); f.close() }, error: (e) => out.push({ error: e.message }) })
  d.configure({ codec })
  for (const f of frames) d.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: Math.round(f.time * 1e6), data: Uint8Array.from(atob(f.data), (s) => s.charCodeAt(0)) }))
  await d.flush()
  return out
}`
