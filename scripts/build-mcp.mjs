// Bundles the MCP server into a single self-contained file so any AI client
// can launch it with plain `node out/mcp/server.js` (no node_modules lookup).
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { readFileSync } from 'node:fs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

await build({
  entryPoints: [resolve(root, 'src/mcp/server.ts')],
  outfile: resolve(root, 'out/mcp/server.js'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  banner: { js: '#!/usr/bin/env node' },
  alias: { '@shared': resolve(root, 'src/shared') },
  define: { __SXPAINT_VERSION__: JSON.stringify(pkg.version) },
  logLevel: 'info'
})
