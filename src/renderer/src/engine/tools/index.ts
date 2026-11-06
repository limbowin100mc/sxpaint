import { editor } from '../editor'
import { cropTool } from './crop'
import { fillTool, gradientTool, pickerTool } from './fillTools'
import { brushTool, eraserTool, pencilTool } from './paint'
import { selectTool } from './select'
import { shapeTool } from './shape'
import { textTool } from './text'
import { handTool, zoomTool } from './viewTools'

export function registerTools(): void {
  for (const t of [selectTool, cropTool, pencilTool, brushTool, eraserTool, fillTool, gradientTool, pickerTool, textTool, shapeTool, zoomTool, handTool]) {
    editor.registerTool(t)
  }
}

export { cropTool, shapeTool, textTool, selectTool }
