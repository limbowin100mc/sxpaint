import type { ReactNode } from 'react'
import { useUi } from '../../state/store'
import { CanvasSizeDialog } from './CanvasSizeDialog'
import { ConnectAiDialog } from './ConnectAiDialog'
import { FilterDialog } from './FilterDialog'
import { RemoveBgDialog } from './RemoveBgDialog'
import { ResizeDialog } from './ResizeDialog'
import { AboutDialog, NewImageDialog, ShortcutsDialog, UnsavedDialog } from './AppDialogs'
import { ExportMotionDialog } from '../../motion'
import { ExportSidebarDialog } from '../../web'
import { AddGeneratorDialog, LoadFontDialog } from '../../fx'

export function DialogHost(): ReactNode {
  const dialog = useUi((s) => s.dialog)
  const close = useUi((s) => s.closeDialog)
  if (!dialog) return null
  const props = dialog.props ?? {}
  switch (dialog.id) {
    case 'new':
      return <NewImageDialog onClose={close} />
    case 'unsaved':
      return <UnsavedDialog name={String(props.name ?? 'Untitled')} />
    case 'shortcuts':
      return <ShortcutsDialog onClose={close} />
    case 'about':
      return <AboutDialog onClose={close} />
    case 'connect-ai':
      return <ConnectAiDialog onClose={close} />
    case 'filter':
      return <FilterDialog key={String(props.filter)} onClose={close} filter={String(props.filter)} />
    case 'resize':
      return <ResizeDialog onClose={close} />
    case 'canvas-size':
      return <CanvasSizeDialog onClose={close} />
    case 'remove-bg':
      return <RemoveBgDialog onClose={close} />
    case 'export-motion':
      return <ExportMotionDialog onClose={close} />
    case 'export-sidebar':
      return <ExportSidebarDialog onClose={close} />
    case 'add-generator':
      return <AddGeneratorDialog onClose={close} />
    case 'load-font':
      return <LoadFontDialog onClose={close} />
    default:
      return null
  }
}
