import { getRenderer } from './three/renderer'
import { nativeOptions } from './engine/native'
import { runCommand } from './engine/commands'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/instrument-sans/wdth.css'
import '@fontsource-variable/bricolage-grotesque/opsz.css'
import './styles/app.css'
import { App } from './App'
import { editor } from './engine/editor'
import { useUi } from './state/store'
import { activeScene, useThreeTool } from './three/state'
import { gizmoForTest } from './three/tool'
import { liveSpace } from './three/space/engine'
import { useSpace } from './three/space/state'
import * as motion from './motion/motion'
import { initAudio } from './motion/audio'
import { bakeEverything } from './three/node-bake'
import * as resources from './three/resources'
import { pathProbe } from './three/pathtrace'
import { startSliceLog, stopSliceLog } from './three/slices'

initAudio()

// The private end-to-end test copy (its user agent says so) drives the canvas
// with real pointer events, and needs to know where the document sits.
if (navigator.userAgent.includes('sxpaint-e2e')) Object.assign(window, { __sxpaintTest: { editor, ui: useUi, three: useThreeTool, scene: activeScene, gizmo: gizmoForTest, space: liveSpace, spaceUi: useSpace, motion, native: nativeOptions, run: runCommand, webgl: getRenderer, bakeEverything, pathProbe, power: { ...resources, startSliceLog, stopSliceLog } } })

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
