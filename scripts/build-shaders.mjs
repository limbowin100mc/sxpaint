// Compiles the native tracer's shaders (native/shaders) with the DirectX compiler
// that comes with the Windows SDK. Returns false where there is none: the core
// then says it has no ray tracing and the app traces with WebGL.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function findDxc() {
  const kits = 'C:/Program Files (x86)/Windows Kits/10/bin'
  if (process.platform !== 'win32' || !existsSync(kits)) return null
  const found = readdirSync(kits).filter((v) => /^10\./.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((v) => join(kits, v, 'x64', 'dxc.exe'))
  return found.find((p) => existsSync(p)) ?? null
}

/** The worked surfaces' shader text (craft.ts, written for WebGL) in the words of HLSL. */
export function craftToHlsl(glsl) {
  // vec3( x ) with one value fills all parts in GLSL; HLSL writes that as a cast.
  let out = ''
  for (let i = 0; i < glsl.length; ) {
    const m = /^(vec|mat)([234])\(/.exec(glsl.slice(i, i + 5))
    if (!m || /\w/.test(glsl[i - 1] ?? '')) { out += glsl[i++]; continue }
    let depth = 1, k = i + 5, commas = 0
    for (; depth; k++) {
      const c = glsl[k]
      if (c === '(') depth++
      else if (c === ')') depth--
      else if (c === ',' && depth === 1) commas++
    }
    const inner = craftToHlsl(glsl.slice(i + 5, k - 1))
    out += commas ? `float${m[2]}(${inner})` : `((float${m[2]})(${inner}))`
    i = k
  }
  return out.replace(/\bvec([234])\b/g, 'float$1').replace(/\bmix\(/g, 'lerp(').replace(/\bfract\(/g, 'frac(').replace(/\bmod\(/g, 'sxMod(')
}

const FLAGS = ['CRAFT', 'EDGE', 'DEEP']

/** `more`: further definitions, for checks. */
export async function buildShaders(root, out, more = []) {
  const dxc = findDxc()
  if (!dxc) return false
  const src = join(root, 'native', 'shaders'), made = join(root, 'native', 'build', 'shaders')
  mkdirSync(made, { recursive: true })
  mkdirSync(out, { recursive: true })
  const craftTs = readFileSync(join(root, 'src/renderer/src/three/craft.ts'), 'utf8')
  const glsl = /export const CRAFT_GLSL = \/\* glsl \*\/ `([\s\S]*?)`/.exec(craftTs)?.[1]
  if (!glsl || glsl.includes('${')) throw new Error('craft.ts no longer holds CRAFT_GLSL as plain text: look at scripts/build-shaders.mjs.')
  const craft = `// Made from craft.ts by scripts/build-shaders.mjs.\nfloat sxMod(float a, float b) { return a - b * floor(a / b); }\n${craftToHlsl(glsl)}`
  const craftAt = join(made, 'craft.hlsl')
  if (!existsSync(craftAt) || readFileSync(craftAt, 'utf8') !== craft) writeFileSync(craftAt, craft)

  const newest = Math.max(statSync(craftAt).mtimeMs, ...readdirSync(src).map((f) => statSync(join(src, f)).mtimeMs))
  const jobs = [{ file: 'read', name: 'read', defines: [] }]
  for (let k = 0; k < 1 << FLAGS.length; k++) jobs.push({ file: 'trace', name: `trace${k}`, defines: FLAGS.flatMap((f, i) => (k & (1 << i) ? ['-D', `SX_${f}=1`] : [])) })
  await Promise.all(jobs.map(({ file, name, defines }) => {
    const to = join(out, `${name}.cso`)
    if (existsSync(to) && statSync(to).mtimeMs > newest) return
    return new Promise((resolve, reject) => execFile(dxc, ['-nologo', ...more.flatMap((d) => ['-D', d]), '-T', 'cs_6_5', '-E', 'main', '-Zpr', '-O3', '-HV', '2021', '-I', made, ...defines, join(src, `${file}.hlsl`), '-Fo', to], (err, so, se) =>
      err ? reject(new Error(`${name}: ${String(se || so).split('\n').slice(0, 30).join('\n')}`)) : resolve()))
  }))
  return true
}

if (process.argv[1]?.endsWith('build-shaders.mjs')) buildShaders(process.cwd(), process.argv[2] ?? join('out', 'native', 'tracer'), process.argv.slice(3)).then((ok) => console.log(ok ? 'shaders built' : 'no DirectX compiler'), (e) => { console.error(e.message); process.exit(1) })
