// When a live edit (a slider, a colour, the arrow keys) counts as finished:
// after a short pause, but never while the mouse button is still down. Holding
// a slider still for a moment is one drag, so it stays one undo step.

let held = false
if (typeof window !== 'undefined' && window.addEventListener) {
  const see = (e: PointerEvent): void => { held = e.type !== 'pointercancel' && e.buttons !== 0 }
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) window.addEventListener(type, see, { capture: true, passive: true })
  window.addEventListener('blur', () => { held = false })
}

/** Runs `done` once `ms` have gone by with no button held. Returns what calls it off. */
export function whenAtRest(done: () => void, ms: number): () => void {
  let timer = 0
  const wait = (): void => {
    timer = window.setTimeout(() => (held ? wait() : done()), ms)
  }
  wait()
  return () => clearTimeout(timer)
}
