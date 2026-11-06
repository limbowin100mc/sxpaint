import { editor } from '../engine/editor'
import { save } from '../engine/io'
import { ui } from '../state/store'

export type DiscardChoice = 'save' | 'discard' | 'cancel'

let resolver: ((choice: DiscardChoice) => void) | null = null

/** Called by the unsaved-changes dialog. */
export function answerDiscard(choice: DiscardChoice): void {
  const r = resolver
  resolver = null
  ui().closeDialog()
  r?.(choice)
}

/**
 * Resolves true when it's fine to throw away the current document: there are
 * no unsaved changes, the user saved them, or chose not to.
 */
export async function confirmDiscard(): Promise<boolean> {
  editor.commitPending()
  if (!editor.dirty) return true
  const choice = await new Promise<DiscardChoice>((resolve) => {
    resolver = resolve
    ui().openDialog('unsaved', { name: editor.name })
  })
  if (choice === 'cancel') return false
  if (choice === 'discard') return true
  return save()
}

export async function requestQuit(): Promise<void> {
  if (await confirmDiscard()) window.sxpaint?.quit()
}
