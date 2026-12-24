// Builds the native core (native/ → out/native/sxcore.exe) with the CMake and
// MSVC that Visual Studio installs. Copies Open Image Denoise beside it when
// native/third_party/oidn holds a release. Skips quietly where there is no
// compiler, so the app still builds; it then runs without the native core.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildShaders } from './build-shaders.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'native')
const build = join(root, 'native', 'build')
// --out <folder> puts the core somewhere else (the e2e tests build into .test).
const outArg = process.argv.indexOf('--out')
const out = outArg > 0 ? process.argv[outArg + 1] : join(root, 'out', 'native')

function findCmake() {
  if (process.platform !== 'win32') return 'cmake'
  const vswhere = 'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe'
  if (!existsSync(vswhere)) return null
  const paths = execFileSync(vswhere, ['-all', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8' })
    .split(/\r?\n/).filter(Boolean)
  for (const p of paths) {
    const c = join(p, 'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe')
    if (existsSync(c)) return c
  }
  return null
}

const cmake = findCmake()
if (!cmake) {
  console.log('native core: no C++ build tools found, skipped (the app runs without it)')
  process.exit(0)
}
try {
  execFileSync(cmake, ['-S', src, '-B', build, '-A', 'x64'], { stdio: ['ignore', 'ignore', 'inherit'] })
  execFileSync(cmake, ['--build', build, '--config', 'Release', '--parallel'], { stdio: ['ignore', 'pipe', 'inherit'] })
} catch (err) {
  console.error('native core: build failed')
  console.error(String(err.stdout ?? err.message).split('\n').filter((l) => /error|warning C4/.test(l)).slice(0, 30).join('\n'))
  process.exit(1)
}
mkdirSync(out, { recursive: true })
copyFileSync(join(build, 'Release', 'sxcore.exe'), join(out, 'sxcore.exe'))
try {
  console.log(await buildShaders(root, join(out, 'tracer')) ? 'native core: with the ray tracing shaders' : 'native core: no DirectX compiler in the Windows SDK, so no ray tracing in it')
} catch (err) {
  console.error(`native core: the shaders failed\n${err.message}`)
  process.exit(1)
}

// Open Image Denoise: the bin folder of a release, if one was unpacked into native/third_party/oidn.
// Not its devices for AMD (HIP) and Intel (SYCL) graphics, nor the SYCL and Level Zero runtimes
// those need: about 22 MB of its 75. OIDN loads each device only if it is there, so on those
// machines it denoises on the CPU; NVIDIA cards keep the CUDA device.
const OIDN_SKIP = /^(OpenImageDenoise_device_(hip|sycl)|sycl\d*|ur_.*)\.dll$/i
const oidnRoot = join(src, 'third_party', 'oidn')
if (existsSync(oidnRoot)) {
  const bin = [join(oidnRoot, 'bin'), ...readdirSync(oidnRoot).map((d) => join(oidnRoot, d, 'bin'))].find((d) => existsSync(join(d, 'OpenImageDenoise.dll')))
  if (bin) {
    mkdirSync(join(out, 'oidn'), { recursive: true })
    for (const f of readdirSync(bin)) {
      if (!/\.dll$/i.test(f) || !statSync(join(bin, f)).isFile()) continue
      if (OIDN_SKIP.test(f)) rmSync(join(out, 'oidn', f), { force: true }) // from an earlier build
      else copyFileSync(join(bin, f), join(out, 'oidn', f))
    }
    // Its licence (Apache 2.0) and third-party notices travel with it.
    const doc = join(dirname(bin), 'doc')
    if (existsSync(doc)) for (const f of readdirSync(doc)) if (/^(LICENSE|third-party).*\.txt$/i.test(f)) copyFileSync(join(doc, f), join(out, 'oidn', f))
    console.log('native core: built, with Open Image Denoise')
  } else console.log('native core: built (native/third_party/oidn has no bin/OpenImageDenoise.dll)')
} else console.log('native core: built')

// Embree (ray tracing): only its DLL and TBB from the release's bin folder (the
// rest of it is samples), with its licence (Apache 2.0) and third-party notices.
const embreeRoot = join(src, 'third_party', 'embree')
if (existsSync(join(embreeRoot, 'bin', 'embree4.dll'))) {
  const dest = join(out, 'embree')
  mkdirSync(dest, { recursive: true })
  for (const f of ['embree4.dll', 'tbb12.dll', 'tbbmalloc.dll']) if (existsSync(join(embreeRoot, 'bin', f))) copyFileSync(join(embreeRoot, 'bin', f), join(dest, f))
  const doc = join(embreeRoot, 'share', 'doc', 'Embree_superbuild')
  if (existsSync(doc)) for (const f of readdirSync(doc)) if (/^(LICENSE|third-party-programs(-TBB)?)\.txt$/i.test(f)) copyFileSync(join(doc, f), join(dest, f))
  console.log('native core: with Embree')
}
