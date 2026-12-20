// Public entry point of the web export module: turning the picture into
// something a website can use (so far, a navigation sidebar).

import { registerCommands } from '../engine/commands'
import { ui } from '../state/store'

let registered = false

export function registerWeb(): void {
  if (registered) return
  registered = true
  registerCommands([
    { id: 'web.export-sidebar', label: 'Export web sidebar…', group: 'File', run: () => ui().openDialog('export-sidebar') }
  ])
}

export { ExportSidebarDialog } from './SidebarDialog'
