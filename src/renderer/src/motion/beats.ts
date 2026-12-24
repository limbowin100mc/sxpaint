// Beat detection and the waveform envelope, on plain samples (no WebAudio), so
// it runs in tests and in the app alike.
//
// Onsets come from rises in loudness in two bands (the low band for kicks,
// the whole band for snares, claps and clicks), tempo from the onsets'
// autocorrelation weighted toward ~120 BPM (the usual octave choice), and the
// beat grid from the phase that lands on the most onsets. Each beat then
// moves to the onset right next to it, so slight drift in a live recording is
// followed.

const ENV_RATE = 100 // onset frames per second

/** Mono samples from channels. */
export function mixDown(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0]
  const n = Math.min(...channels.map((c) => c.length))
  const out = new Float32Array(n)
  for (const c of channels) for (let i = 0; i < n; i++) out[i] += c[i] / channels.length
  return out
}

/** Peak loudness per slice, 0 to 1, `perSecond` slices a second. */
export function peaksOf(samples: Float32Array, rate: number, perSecond = 50): number[] {
  const step = Math.max(1, Math.round(rate / perSecond))
  const out: number[] = []
  let top = 1e-9
  for (let i = 0; i < samples.length; i += step) {
    let m = 0
    const end = Math.min(samples.length, i + step)
    for (let k = i; k < end; k++) {
      const v = Math.abs(samples[k])
      if (v > m) m = v
    }
    out.push(m)
    if (m > top) top = m
  }
  return out.map((v) => Math.round((v / top) * 1000) / 1000)
}

/** Onset strength, ENV_RATE frames a second. */
export function onsetEnvelope(samples: Float32Array, rate: number): Float32Array {
  const hop = Math.max(1, Math.round(rate / ENV_RATE))
  const win = hop * 2
  const frames = Math.max(0, Math.floor((samples.length - win) / hop) + 1)
  // A one-pole low pass at ~150 Hz for the kick band.
  const a = Math.exp((-2 * Math.PI * 150) / rate)
  const low = new Float32Array(samples.length)
  let y = 0
  for (let i = 0; i < samples.length; i++) low[i] = y = (1 - a) * samples[i] + a * y
  const eAll = new Float32Array(frames), eLow = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    let s = 0, sl = 0
    const o = f * hop
    for (let k = 0; k < win; k++) {
      const v = samples[o + k], l = low[o + k]
      s += v * v
      sl += l * l
    }
    eAll[f] = Math.log1p(1000 * Math.sqrt(s / win))
    eLow[f] = Math.log1p(1000 * Math.sqrt(sl / win))
  }
  const out = new Float32Array(frames)
  for (let f = 1; f < frames; f++) out[f] = Math.max(0, eAll[f] - eAll[f - 1]) + Math.max(0, eLow[f] - eLow[f - 1])
  // Take away the local average so steady sound doesn't count as onsets.
  const half = 10
  const pre = new Float64Array(frames + 1)
  for (let f = 0; f < frames; f++) pre[f + 1] = pre[f] + out[f]
  const res = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    const lo = Math.max(0, f - half), hi = Math.min(frames, f + half + 1)
    res[f] = Math.max(0, out[f] - (pre[hi] - pre[lo]) / (hi - lo))
  }
  return res
}


export interface BeatResult {
  bpm: number
  /** Beat times in the sound's own seconds. */
  beats: number[]
  /** How clearly the beat stood out, 0 to 1. */
  confidence: number
}

export interface BeatOptions {
  minBpm?: number
  maxBpm?: number
  /** A known tempo: only the phase is found. */
  bpm?: number
  /** Leave the grid even (no moving beats onto nearby onsets). */
  strict?: boolean
}

export function detectBeats(samples: Float32Array, rate: number, opts: BeatOptions = {}): BeatResult {
  const env = onsetEnvelope(samples, rate)
  const n = env.length
  // Frames a second as the envelope really has them (its hop is a whole number of samples).
  const fr = rate / Math.max(1, Math.round(rate / ENV_RATE))
  /** The time a frame stands for: the middle of its window. */
  const frameTime = (f: number): number => (f + 1) / fr
  if (n < ENV_RATE) return { bpm: 0, beats: [], confidence: 0 }
  const minBpm = Math.max(30, opts.minBpm ?? 60), maxBpm = Math.min(300, opts.maxBpm ?? 200)
  let period: number
  let confidence = 0
  let mean = 0
  for (let f = 0; f < n; f++) mean += env[f]
  mean /= n
  if (opts.bpm) period = (60 * fr) / opts.bpm
  else {
    const minLag = Math.floor((60 * fr) / maxBpm), maxLag = Math.ceil((60 * fr) / minBpm)
    const ac = new Float64Array(maxLag + 2)
    for (let lag = Math.max(1, minLag - 1); lag <= maxLag + 1; lag++) {
      let s = 0
      for (let f = lag; f < n; f++) s += env[f] * env[f - lag]
      ac[lag] = s / (n - lag)
    }
    let best = -1, bestScore = -Infinity
    for (let lag = minLag; lag <= maxLag; lag++) {
      // A multiple of the beat also lines up: count the lag's half and double too, and lean toward ~120 BPM.
      const bpm = (60 * fr) / lag
      const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2)
      const score = (ac[lag] + 0.5 * (ac[lag * 2] ?? 0) + 0.25 * (lag % 2 ? 0 : ac[lag / 2] ?? 0)) * prior
      if (score > bestScore) {
        bestScore = score
        best = lag
      }
    }
    // Between frames: a parabola through the peak and its neighbours.
    const y0 = ac[best - 1] ?? ac[best], y1 = ac[best], y2 = ac[best + 1] ?? ac[best]
    const d = y0 - 2 * y1 + y2
    period = best + (Math.abs(d) > 1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / d)) : 0)
    let energy = 0
    for (let f = 0; f < n; f++) energy += env[f] * env[f]
    confidence = Math.max(0, Math.min(1, (ac[best] - mean * mean) / Math.max(1e-12, energy / n - mean * mean)))
  }
  // The phase that lands on the most onset strength (a frame either side counts).
  const strength = (x: number): number => {
    const i = Math.round(x)
    return (env[i] ?? 0) + 0.5 * ((env[i - 1] ?? 0) + (env[i + 1] ?? 0))
  }
  let phase = 0, phaseScore = -Infinity
  for (let p = 0; p < period; p += 0.5) {
    let s = 0
    for (let x = p; x < n; x += period) s += strength(x)
    if (s > phaseScore) {
      phaseScore = s
      phase = p
    }
  }
  const frames: number[] = []
  if (opts.strict) for (let x = phase; x < n; x += period) frames.push(x)
  else {
    // Track: each beat is looked for a period after the last one, near where it is expected.
    const reach = Math.max(2, Math.round(period * 0.15))
    const look = (at: number): number => {
      let bi = -1, bv = -Infinity
      for (let k = Math.round(at) - reach; k <= Math.round(at) + reach; k++) {
        if (k < 0 || k >= n) continue
        const d = (k - at) / reach
        const v = env[k] * (1 - 0.5 * d * d)
        if (v > bv) {
          bv = v
          bi = k
        }
      }
      return bi >= 0 && env[bi] > mean * 3 ? bi : at
    }
    let step = period
    for (let x = look(phase); x < n; ) {
      frames.push(x)
      const next = look(x + step)
      // The step follows the tempo slowly; a missed beat keeps the step.
      if (next !== x + step) step = Math.max(period * 0.9, Math.min(period * 1.1, step * 0.8 + (next - x) * 0.2))
      x = next
    }
  }
  // The tempo from the beats found: the slope through them.
  if (!opts.bpm && frames.length > 3) {
    const m = frames.length
    let sx = 0, sy = 0, sxx = 0, sxy = 0
    frames.forEach((y, i) => {
      sx += i
      sy += y
      sxx += i * i
      sxy += i * y
    })
    const slope = (m * sxy - sx * sy) / (m * sxx - sx * sx)
    if (slope > 0 && Math.abs(slope - period) < period * 0.1) period = slope
  }
  const beats = frames.map((f) => Math.round(frameTime(f) * 1000) / 1000)
  return { bpm: Math.round(((60 * fr) / period) * 100) / 100, beats, confidence: Math.round(confidence * 100) / 100 }
}

/** The time of beat b (fractional, from 0) among beat times, carrying on past either end at the nearest spacing. */
export function beatTime(beats: number[], b: number): number {
  if (!beats.length) return NaN
  if (beats.length === 1) return beats[0] + b * 0.5
  if (b <= 0) return beats[0] + b * (beats[1] - beats[0])
  const last = beats.length - 1
  if (b >= last) return beats[last] + (b - last) * (beats[last] - beats[last - 1])
  const i = Math.floor(b)
  return beats[i] + (b - i) * (beats[i + 1] - beats[i])
}

/** An even grid of beats from a tempo and a first beat, up to `until`. */
export function beatGrid(bpm: number, first: number, until: number): number[] {
  const step = 60 / bpm
  const out: number[] = []
  for (let t = first; t <= until + 1e-9 && out.length < 20000; t += step) out.push(Math.round(t * 1000) / 1000)
  return out
}
