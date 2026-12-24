// Unit tests: bundles each tests/unit/*.test.ts with esbuild (so source files
// can be imported without extensions or path aliases) and runs them with
// Node's built-in test runner. No test framework to install.
//
//   npm test                 every unit test
//   npm test -- migrate      only files whose name contains "migrate"

import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = join(root, 'tests', 'unit')
// SXPAINT_TEST_OUT: an output folder of its own, so runs side by side don't clear each other's.
const outDir = join(root, '.test', `unit${process.env.SXPAINT_TEST_OUT ?? ''}`)
const filter = process.argv[2] ?? ''

const files = readdirSync(srcDir).filter((f) => f.endsWith('.test.ts') && f.includes(filter))
if (files.length === 0) {
  console.error(`No unit tests match "${filter}".`)
  process.exit(1)
}

rmSync(outDir, { recursive: true, force: true })
await build({
  entryPoints: files.map((f) => join(srcDir, f)),
  outdir: outDir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  alias: { '@shared': join(root, 'src', 'shared'), '@': join(root, 'src', 'renderer', 'src') },
  define: { 'import.meta.env.ROOT': JSON.stringify(root) },
  logLevel: 'warning',
  // Workers and files only the app's own build can load: nothing a unit test runs.
  loader: { '.css': 'empty' },
  plugins: [{
    name: 'app-only',
    setup(b) {
      b.onResolve({ filter: /\?(worker|url|raw)/ }, (a) => ({ path: a.path, namespace: 'app-only' }))
      b.onLoad({ filter: /.*/, namespace: 'app-only' }, () => ({ contents: 'export default class {}' }))
    }
  }]
})

const run = spawnSync(process.execPath, ['--test', ...files.map((f) => join(outDir, f.replace(/\.ts$/, '.mjs')))], {
  stdio: 'inherit',
  env: { ...process.env, SXPAINT_ROOT: root }
})
process.exit(run.status ?? 1)
