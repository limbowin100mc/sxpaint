// Which object's graph is open in the geometry node editor.

import { create } from 'zustand'
import { closeNodeEditor } from '../NodeEditor'

interface GeoEditorState {
  objectId: string | null
  stepId: string | null
}

export const useGeoEditor = create<GeoEditorState>(() => ({ objectId: null, stepId: null }))

/** Both node editors live in the same place, so opening one closes the other. */
export function openGeoEditor(objectId: string, stepId: string): void {
  closeNodeEditor()
  useGeoEditor.setState({ objectId, stepId })
}

export const closeGeoEditor = (): void => {
  if (useGeoEditor.getState().objectId) useGeoEditor.setState({ objectId: null, stepId: null })
}
