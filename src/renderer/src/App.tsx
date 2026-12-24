import { useEffect, useState, type ReactNode } from 'react'
import { GeoEditor } from './three/geo/GeoEditor'
import { NodeEditor } from './three/NodeEditor'
import { X } from 'lucide-react'
import { WHITE } from './engine/color'
import { editor } from './engine/editor'
import { installAiBridge } from './engine/ai'
import { registerFilterCommands } from './engine/filters'
import { registerTools } from './engine/tools'
import { registerThree } from './three'
import { SpaceStrip } from './three/space/SpaceTabs'
import { SpaceView } from './three/space/SpaceView'
import { UvPanel } from './three/space/UvPanel'
import { useSpace } from './three/space/state'
import { registerMotion, Timeline } from './motion'
import { registerWeb } from './web'
import { registerFx } from './fx'
import { openDocument, registerAppCommands } from './app/commands'
import { requestQuit } from './app/session'
import { useKeyboard, useTheme, useWindowTitle } from './app/setup'
import { useEditor } from './hooks/useEditor'
import { ui, useUi, type DialogId, type ToolId } from './state/store'
import { installPhotoWatcher, openPhotoPath } from './photo/segments'
import { CommandPalette } from './ui/CommandPalette'
import { DialogHost } from './ui/dialogs/DialogHost'
import { Dock } from './ui/Dock'
import { TooltipHost } from './ui/kit'
import { OptionsBar } from './ui/OptionsBar'
import { Stage } from './ui/Stage'
import { StatusBar } from './ui/StatusBar'
import { TitleBar } from './ui/TitleBar'
import { ToolRail } from './ui/ToolRail'

let booted = false

/** One-time startup, safe under React StrictMode's double effects. */
function boot(): void {
  if (booted) return
  booted = true
  registerTools()
  registerThree()
  registerMotion()
  registerWeb()
  registerFx()
  registerAppCommands()
  registerFilterCommands()
  editor.newDocument(1280, 800, WHITE)
  const start = ui().tool
  editor.setTool(start === '3d' ? 'brush' : start)
  // Development aid: #dialog=new&tool=shape&theme=light opens that state.
  const hash = new URLSearchParams(location.hash.slice(1))
  const tool = hash.get('tool'), dialog = hash.get('dialog'), theme = hash.get('theme')
  if (tool) editor.setTool(tool as ToolId)
  if (theme === 'light' || theme === 'dark') ui().set({ theme })
  // Development aid: #photo=C:/path/to.png opens that file in Photo edit.
  const photo = hash.get('photo')
  if (photo) setTimeout(() => void openPhotoPath(photo), 300)
  if (dialog) ui().openDialog(dialog as DialogId, hash.get('props') ? JSON.parse(hash.get('props')!) : undefined)
}

function Toasts(): ReactNode {
  const toasts = useUi((s) => s.toasts)
  const dismiss = useUi((s) => s.dismissToast)
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast" data-tone={t.tone}>
          <span>{t.text}</span>
          <button type="button" className="icon-btn icon-btn--sm" style={{ color: 'inherit' }} aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  )
}

export function App(): ReactNode {
  const [ready] = useState(() => {
    boot()
    return true
  })
  useEditor('doc', 'history')
  const showStatus = useUi((s) => s.showStatusBar)
  const space = useSpace((s) => (s.open ? (s.side ? 'side' : 'wide') : undefined))
  const flat = useSpace((s) => s.open && (s.tab === 'uv' || s.tab === 'paint'))
  useTheme()
  useKeyboard()
  useWindowTitle(editor.name, editor.dirty)

  useEffect(() => installAiBridge(), [])
  useEffect(() => installPhotoWatcher(), [])

  useEffect(() => {
    const offs = [
      window.sxpaint?.onOpenPath((path) => void openDocument(path)),
      window.sxpaint?.onRequestClose(() => void requestQuit())
    ]
    return () => offs.forEach((off) => off?.())
  }, [])

  if (!ready) return null
  return (
    <div className="app" data-space={space} data-flat={flat || undefined}>
      <TitleBar />
      <OptionsBar />
      <ToolRail />
      <Stage />
      {flat && <UvPanel />}
      {space && <SpaceView />}
      <Dock />
      <Timeline />
      <NodeEditor />
      <GeoEditor />
      {space && <SpaceStrip />}
      {showStatus && !space && <StatusBar />}
      <DialogHost />
      <CommandPalette />
      <Toasts />
      <TooltipHost />
    </div>
  )
}
