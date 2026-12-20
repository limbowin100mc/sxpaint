// Dialogs of the effects module: the animated background gallery and the
// font loader.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FileUp } from 'lucide-react'
import { editor } from '../engine/editor'
import { loadFontFile, loadGoogleFont, useFonts } from '../engine/fonts'
import * as M from '../motion/motion'
import { ui } from '../state/store'
import { Dialog } from '../ui/kit'
import { addGeneratorLayer } from './api'
import { defaultGenParams, drawGenerator, GEN_DEFS, PARTICLE_PRESETS } from './generators'

interface Choice {
  type: string
  style?: string
  label: string
  hint: string
}

const PARTICLE_HINTS: Record<string, string> = {
  snow: 'Soft flakes drifting down.',
  rain: 'Fast streaks slanting down.',
  sparks: 'Hot streaks flying up and burning out.',
  embers: 'Glowing embers rising from a fire.',
  confetti: 'Tumbling paper in party colors.',
  stars: 'A twinkling night sky.',
  bokeh: 'Big, soft out-of-focus lights.',
  fireflies: 'Glowing dots wandering in the dark.',
  bubbles: 'Rising bubbles with a highlight.',
  dust: 'Fine motes floating in the light.',
  hearts: 'Hearts floating up.',
  petals: 'Blossom petals falling and turning.'
}

const CHOICES: Choice[] = [
  ...GEN_DEFS.filter((d) => d.type !== 'particles').map((d) => ({ type: d.type, label: d.label, hint: d.hint })),
  ...Object.keys(PARTICLE_PRESETS).map((s) => ({
    type: 'particles',
    style: s,
    label: s[0].toUpperCase() + s.slice(1),
    hint: PARTICLE_HINTS[s] ?? 'Particles that loop seamlessly.'
  }))
]

const PW = 480, PH = 270

function Preview({ choice }: { choice: Choice }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = ref.current
    if (!c) return
    c.width = PW
    c.height = PH
    const g = c.getContext('2d')!
    const gen = { type: choice.type, params: defaultGenParams(choice.type, choice.style) }
    // Particles are sized for a full canvas: scale them down for the thumbnail.
    if (choice.type === 'particles') {
      gen.params.count = Math.max(6, Math.round(Number(gen.params.count) * 0.35))
      gen.params.size = Number(gen.params.size) * 0.6
    }
    let raf = 0
    const draw = (now: number): void => {
      const t = (now / 1000) % 5
      drawGenerator(gen, g, PW, PH, t, 5)
      if (choice.type === 'particles') {
        // Particles are transparent: show them over a dark sky.
        g.save()
        g.globalCompositeOperation = 'destination-over'
        g.fillStyle = '#10131c'
        g.fillRect(0, 0, PW, PH)
        g.restore()
      }
      raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [choice])
  return <canvas ref={ref} aria-hidden />
}

export function AddGeneratorDialog({ onClose }: { onClose: () => void }): ReactNode {
  const pick = (c: Choice): void => {
    try {
      addGeneratorLayer(c.type, c.style ? { style: c.style } : {}, c.style ? `${c.label}` : undefined)
      ui().set({ rightTab: 'effects' })
      onClose()
      M.openMotion()
      M.play()
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  }
  return (
    <Dialog
      title="Animated background"
      lede="Adds a layer that draws itself every frame and loops seamlessly. Change its settings in the Effects tab; put it under your artwork or set it to Screen for an overlay."
      onClose={onClose}
      wide
    >
      <div className="gen-gallery">
        {CHOICES.map((c) => (
          <button key={`${c.type}-${c.style ?? ''}`} type="button" className="gen-card" onClick={() => pick(c)}>
            <Preview choice={c} />
            <span className="gen-card__name">{c.label}</span>
            <span className="gen-card__hint">{c.hint}</span>
          </button>
        ))}
      </div>
    </Dialog>
  )
}

const WEIGHTS = [300, 400, 500, 600, 700, 800, 900]
const IDEAS = ['Inter', 'Space Grotesk', 'Poppins', 'Sora', 'Outfit', 'Syne', 'Unbounded', 'Bebas Neue', 'Playfair Display', 'JetBrains Mono']

export function LoadFontDialog({ onClose }: { onClose: () => void }): ReactNode {
  const [family, setFamily] = useState('')
  const [weights, setWeights] = useState<number[]>([400, 600, 700, 800])
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState<string | null>(null)
  const families = useFonts((s) => s.families)

  const load = async (): Promise<void> => {
    const name = family.trim()
    if (!name) return
    setBusy(true)
    try {
      const r = await loadGoogleFont(name, weights)
      setLoaded(r.family)
      ui().setOption('text', { font: r.family })
      editor.emit('tool')
      ui().toast(`${r.family} is ready: it's selected in the Text tool.`)
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const fromFile = async (): Promise<void> => {
    const f = await window.sxpaint?.openFile([{ name: 'Fonts', extensions: ['ttf', 'otf', 'woff', 'woff2'] }])
    if (!f) return
    try {
      const r = await loadFontFile(f.path)
      setLoaded(r.family)
      ui().setOption('text', { font: r.family })
      editor.emit('tool')
      ui().toast(`${r.family} is ready: it's selected in the Text tool.`)
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  }

  return (
    <Dialog
      title="Add a font"
      lede="Any family from Google Fonts, or a font file. It works in the Text tool and for AI drawing. Downloaded fonts are kept for offline use."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={() => void fromFile()}>
            <FileUp size={14} />
            From a file…
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn--ghost" onClick={onClose}>Close</button>
          <button type="button" className="btn btn--primary" disabled={busy || !family.trim()} onClick={() => void load()}>
            {busy ? 'Downloading…' : 'Add font'}
          </button>
        </>
      }
    >
      <div className="font-dialog__row">
        <input
          className="font-dialog__input"
          autoFocus
          placeholder="Family name, e.g. Space Grotesk"
          aria-label="Font family"
          value={family}
          onChange={(e) => setFamily(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') void load()
          }}
        />
      </div>
      <div className="font-dialog__row" style={{ marginTop: 8 }}>
        {IDEAS.map((n) => (
          <button key={n} type="button" className="mo-chip" onClick={() => setFamily(n)}>{n}</button>
        ))}
      </div>
      <div className="font-dialog__row" style={{ marginTop: 12 }}>
        <span style={{ color: 'var(--ink-2)' }}>Weights</span>
        {WEIGHTS.map((w) => (
          <label key={w} className="toggle">
            <input
              type="checkbox"
              checked={weights.includes(w)}
              onChange={(e) => setWeights((ws) => (e.target.checked ? [...ws, w] : ws.filter((x) => x !== w)).sort((a, b) => a - b))}
            />
            {w}
          </label>
        ))}
      </div>
      {loaded && <p className="font-dialog__sample" style={{ fontFamily: `"${loaded}"` }}>The quick brown fox jumps</p>}
      {families.length > 0 && <p className="fx-hint">Loaded this session: {families.join(', ')}</p>}
    </Dialog>
  )
}
