// Command registry: one place for every action, shared by menus, keyboard
// shortcuts and the command palette.

export interface Command {
  id: string
  label: string
  /** Shortcut in display form, e.g. "Ctrl+Shift+N". Also used for matching. */
  shortcut?: string
  /** Extra key combos that trigger the command but aren't displayed. */
  aliases?: string[]
  run: () => void | Promise<void>
  enabled?: () => boolean
  checked?: () => boolean
  /** Shown in the command palette. */
  group?: string
  /** Fires even while typing in a text field. */
  global?: boolean
}

const registry = new Map<string, Command>()

export function registerCommands(cmds: Command[]): void {
  for (const c of cmds) registry.set(c.id, c)
}

export function getCommand(id: string): Command | undefined {
  return registry.get(id)
}

export function allCommands(): Command[] {
  return [...registry.values()]
}

export function runCommand(id: string): void {
  const c = registry.get(id)
  if (!c || (c.enabled && !c.enabled())) return
  void c.run()
}

const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform)

/** Normalises a KeyboardEvent to the same form as `shortcut` strings. */
export function comboFromEvent(e: KeyboardEvent): string {
  const parts: string[] = []
  if (e.ctrlKey || e.metaKey) parts.push('ctrl')
  if (e.shiftKey) parts.push('shift')
  if (e.altKey) parts.push('alt')
  let key = e.key.toLowerCase()
  if (key === ' ') key = 'space'
  if (key === '+') key = '='
  if (e.code.startsWith('Digit')) key = e.code.slice(5)
  if (e.code === 'BracketLeft') key = '['
  if (e.code === 'BracketRight') key = ']'
  if (e.code === 'Slash') key = '/'
  parts.push(key)
  return parts.join('+')
}

export function normalizeCombo(shortcut: string): string {
  const parts = shortcut.toLowerCase().split('+').map((p) => p.trim())
  const key = parts.pop() ?? ''
  const mods = ['ctrl', 'shift', 'alt'].filter((m) => parts.includes(m) || (m === 'ctrl' && parts.includes('cmd')))
  const named: Record<string, string> = { del: 'delete', esc: 'escape', plus: '=', minus: '-' }
  return [...mods, named[key] ?? key].join('+')
}

export function findByCombo(combo: string): Command | undefined {
  for (const c of registry.values()) {
    if (c.shortcut && normalizeCombo(c.shortcut) === combo) return c
    if (c.aliases?.some((a) => normalizeCombo(a) === combo)) return c
  }
  return undefined
}

/** Shortcut text for the current platform (Ctrl → ⌘ on macOS). */
export function displayShortcut(s: string): string {
  return isMac ? s.replace(/Ctrl\+/g, '⌘').replace(/Shift\+/g, '⇧').replace(/Alt\+/g, '⌥') : s
}
