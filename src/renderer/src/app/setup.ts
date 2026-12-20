import { useEffect } from 'react'
import { contrastRatio, parseColor, toCss, toHex, type RGBA } from '../engine/color'
import { comboFromEvent, findByCombo, runCommand } from '../engine/commands'
import { editor } from '../engine/editor'
import { useUi } from '../state/store'

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

/** Applies the theme to the document, the canvas renderer and the native title bar. */
export function useTheme(): void {
  const theme = useUi((s) => s.theme)
  const primary = useUi((s) => s.primary)

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      const effective = theme === 'system' ? (mq.matches ? 'dark' : 'light') : theme
      document.documentElement.dataset.theme = effective
      editor.setTheme({
        ground: cssVar('--ground'),
        checkA: cssVar('--check-a'),
        checkB: cssVar('--check-b'),
        shadow: cssVar('--canvas-shadow'),
        handleFill: '#ffffff',
        handleStroke: '#1a1a1a',
        guide: cssVar('--ai')
      })
      window.sxpaint?.setTitleBarColors({ color: cssVar('--panel'), symbolColor: cssVar('--ink') })
      window.dispatchEvent(new Event('sxpaint:theme'))
    }
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [theme])

  // The interface borrows the paint you're holding (with a contrast guard).
  useEffect(() => {
    const apply = (): void => {
      const root = document.documentElement.style
      const panel = parseColor(cssVar('--panel')) ?? { r: 36, g: 36, b: 36, a: 1 }
      const ink = cssVar('--ink') || '#ececec'
      const solid: RGBA = { ...primary, a: 1 }
      const readable = primary.a > 0.35 && contrastRatio(solid, panel) >= 1.9
      root.setProperty('--pigment', toCss(primary.a < 0.05 ? { ...panel, a: 1 } : primary))
      root.setProperty('--pigment-ring', readable ? toHex(solid) : ink)
    }
    apply()
    window.addEventListener('sxpaint:theme', apply)
    return () => window.removeEventListener('sxpaint:theme', apply)
  }, [primary])
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  if (tag === 'TEXTAREA' || el.isContentEditable) return true
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type
    return !['checkbox', 'radio', 'range', 'button'].includes(type)
  }
  return tag === 'SELECT'
}

/** Global keyboard handling: tool keys, commands, Space-to-pan, Escape. */
export function useKeyboard(): void {
  useEffect(() => {
    const down = (e: KeyboardEvent): void => {
      if (useUi.getState().dialog) return
      if (document.querySelector('.menu, .palette')) return
      const typing = isTyping(e.target)
      const combo = comboFromEvent(e)
      if (typing) {
        const cmd = findByCombo(combo)
        if (cmd?.global) {
          e.preventDefault()
          void cmd.run()
        }
        return
      }
      // Shift+Space plays the animation; Space alone pans.
      if (e.key === ' ' && e.shiftKey) {
        e.preventDefault()
        if (!e.repeat) runCommand('motion.play')
        return
      }
      if (e.key === ' ' && !e.repeat) {
        e.preventDefault()
        editor.setSpaceHeld(true)
        return
      }
      if (e.key === ' ') {
        e.preventDefault()
        return
      }
      if (editor.tool?.key?.(e)) {
        e.preventDefault()
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        if (editor.tool?.cancel?.()) return
        if (editor.floating) editor.cancelFloating()
        else if (editor.selection) editor.deselect()
        return
      }
      const cmd = findByCombo(combo)
      if (cmd && (!cmd.enabled || cmd.enabled())) {
        e.preventDefault()
        void cmd.run()
      } else if (cmd) {
        e.preventDefault()
      }
    }
    const up = (e: KeyboardEvent): void => {
      if (e.key === ' ') editor.setSpaceHeld(false)
    }
    const blur = (): void => editor.setSpaceHeld(false)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [])
}

/** Keeps the window title in sync with the document. */
export function useWindowTitle(name: string, dirty: boolean): void {
  useEffect(() => {
    window.sxpaint?.setTitle(`${dirty ? '• ' : ''}${name} - sxpaint`)
  }, [name, dirty])
}
