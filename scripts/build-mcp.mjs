// Bundles the MCP server into a single self-contained file so any AI client
// can launch it with plain `node out/mcp/server.js` (no node_modules lookup).
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

await build({
  entryPoints: [resolve(root, 'src/mcp/server.ts')],
  outfile: resolve(root, 'out/mcp/server.js'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  banner: { js: '#!/usr/bin/env node' },
  alias: { '@shared': resolve(root, 'src/shared') },
  logLevel: 'info'
})
