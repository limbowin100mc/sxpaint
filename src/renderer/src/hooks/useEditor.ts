import { useSyncExternalStore } from 'react'
import { editor, type Topic } from '../engine/editor'

/**
 * Re-renders the component whenever any of the given editor topics change.
 * Versions only ever increase, so their sum is a valid change token.
 */
export function useEditor(...topics: Topic[]): number {
  return useSyncExternalStore(
    (cb) => {
      const offs = topics.map((t) => editor.on(t, cb))
      return () => offs.forEach((off) => off())
    },
    () => topics.reduce((sum, t) => sum + editor.version(t), 0)
  )
}
