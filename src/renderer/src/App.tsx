import { useEffect, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { WHITE } from './engine/color'
import { editor } from './engine/editor'
import { installAiBridge } from './engine/ai'
import { registerFilterCommands } from './engine/filters'
import { registerTools } from './engine/tools'
import { registerThree } from './three'
import { openDocument, registerAppCommands } from './app/commands'
import { requestQuit } from './app/session'
import { useKeyboard, useTheme, useWindowTitle } from './app/setup'
import { useEditor } from './hooks/useEditor'
import { ui, useUi, type DialogId, type ToolId } from './state/store'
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
  useTheme()
  useKeyboard()
  useWindowTitle(editor.name, editor.dirty)

  useEffect(() => installAiBridge(), [])

  useEffect(() => {
    const offs = [
      window.sxpaint?.onOpenPath((path) => void openDocument(path)),
      window.sxpaint?.onRequestClose(() => void requestQuit())
    ]
    return () => offs.forEach((off) => off?.())
  }, [])

  if (!ready) return null
  return (
    <div className="app">
      <TitleBar />
      <OptionsBar />
      <ToolRail />
      <Stage />
      <Dock />
      {showStatus && <StatusBar />}
      <DialogHost />
      <CommandPalette />
      <Toasts />
      <TooltipHost />
    </div>
  )
}
