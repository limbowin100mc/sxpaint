// Shared between the Electron main process and the MCP server.

/** Ports tried in order; the first free one wins. */
export const BRIDGE_PORTS = Array.from({ length: 12 }, (_, i) => 47820 + i)

/** Written to ~/.sxpaint/bridge.json while sxpaint is running. */
export interface BridgeDiscovery {
  port: number
  token: string
  pid: number
  /** How to start sxpaint again (used by the MCP server when the app is closed). */
  launch: { command: string; args: string[] }
}

/** The app's answer to a client's `hello`. */
export interface BridgeWelcome {
  type: 'welcome'
  app: 'sxpaint'
  /** The app's version (package.json). */
  version: string
  /** Methods this build of the app answers. Absent in apps built before the check existed. */
  methods?: string[]
}
