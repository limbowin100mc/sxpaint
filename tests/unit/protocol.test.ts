// The bridge's method list, the renderer's handlers and the MCP server's tools
// must name the same methods, or the version check reports the wrong thing and
// tools fail with "Unknown method".

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { METHODS } from '../../src/shared/protocol'

const root = process.env.SXPAINT_ROOT ?? process.cwd()
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8')

/** Keys of `const handlers = { ... }` in the renderer's AI executor. */
function handlerNames(): string[] {
  const src = read('src/renderer/src/engine/ai.ts')
  const start = src.indexOf('const handlers: Record<string')
  assert.ok(start >= 0, 'handlers table not found in ai.ts')
  // The table ends at the first line that is only "}" after it starts.
  const end = src.indexOf('\n}\n', start)
  const body = src.slice(start, end)
  return [...body.matchAll(/^ {2}([a-z_0-9]+)(?::|\()/gm)].map((m) => m[1])
}

/** Tools the MCP server registers, and which of them it answers itself. */
function serverTools(): { all: string[]; local: string[] } {
  const src = read('src/mcp/server.ts')
  const all: string[] = []
  const local: string[] = []
  const re = /^tool\('([a-z_0-9]+)', \{([\s\S]*?)^\}\)/gm
  for (const m of src.matchAll(re)) {
    all.push(m[1])
    if (/^\s*local: true/m.test(m[2])) local.push(m[1])
  }
  return { all, local }
}

const sorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort()

test('METHODS has no duplicates', () => {
  assert.equal(new Set(METHODS).size, METHODS.length)
})

test('METHODS matches the renderer handlers', () => {
  assert.deepEqual(sorted(handlerNames()), sorted(METHODS))
})

test('METHODS matches the MCP tools that forward to the app', () => {
  const { all, local } = serverTools()
  assert.deepEqual(sorted(all.filter((t) => !local.includes(t))), sorted(METHODS))
})

test('server-only tools are not app methods', () => {
  const { local } = serverTools()
  assert.ok(local.includes('get_version'))
  for (const t of local) assert.ok(!(METHODS as readonly string[]).includes(t), `${t} is local but listed in METHODS`)
})
