import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, SphereGeometry, Mesh, Texture } from 'three'
import { fitPictures, layerBytes, packSquares, pixelsFor, roundSize, textureSizeFor } from '../../src/renderer/src/three/texture-fit'
import { MATERIAL_FLOATS, patchReads, PICTURE_FIELDS, placeCode, writeCodes } from '../../src/renderer/src/three/path-textures'
import { limits, setLimits } from '../../src/renderer/src/three/resources'
// @ts-expect-error the library ships no types for its insides
import { MaterialsTexture } from 'three-gpu-pathtracer/src/uniforms/MaterialsTexture.js'

const MB = 1048576

/** A flat square of `side` units, `far` away, in a 1000 px high view of 90 degrees. */
function facing(side: number, far: number, turn = 0) {
  const camera = new PerspectiveCamera(90, 1.6, 0.1, 10000)
  camera.position.z = far
  camera.updateMatrixWorld()
  const mesh = new Mesh(new PlaneGeometry(1, 1, 8, 8))
  mesh.scale.setScalar(side)
  mesh.rotation.y = turn
  mesh.updateMatrixWorld()
  return { mesh, view: { camera, width: 1600, height: 1000 } }
}

test('one texel per pixel: the size follows how large the picture shows', () => {
  // At distance 100 a 90 degree view is 200 units high over 1000 px: 5 px a unit.
  const a = facing(100, 100)
  assert.ok(Math.abs(pixelsFor(a.mesh, a.view) - 500) < 5, String(pixelsFor(a.mesh, a.view)))
  assert.equal(textureSizeFor(a.mesh, a.view), 512)
  const near = facing(100, 25)
  assert.ok(Math.abs(pixelsFor(near.mesh, near.view) - 2000) < 20)
  assert.equal(textureSizeFor(near.mesh, near.view), 2048)
  // Repeated three times across, each repeat covers a third of the pixels.
  assert.ok(Math.abs(pixelsFor({ geometry: a.mesh.geometry, matrixWorld: a.mesh.matrixWorld, repeat: [3, 3] }, a.view) - 500 / 3) < 3)
  // Turned nearly edge-on it still needs its full height.
  const turned = facing(100, 100, 1.4)
  assert.ok(pixelsFor(turned.mesh, turned.view) > 450, String(pixelsFor(turned.mesh, turned.view)))
})

test('only what is in view counts, and a surface running under the camera is measured by its parts', () => {
  const a = facing(100, 100)
  a.mesh.position.x = 5000
  a.mesh.updateMatrixWorld()
  assert.equal(pixelsFor(a.mesh, a.view), 0)
  assert.equal(textureSizeFor(a.mesh, a.view), 512)
  // A floor of two triangles, 1000 units wide, 20 below the eye.
  const floor = new Mesh(new PlaneGeometry(1000, 1000))
  floor.rotation.x = -Math.PI / 2
  floor.position.y = -20
  floor.updateMatrixWorld()
  const camera = new PerspectiveCamera(90, 1.6, 0.1, 10000)
  camera.updateMatrixWorld()
  const px = pixelsFor(floor, { camera, width: 1600, height: 1000 })
  // Where it is nearest (20 ahead) 25 px a unit, twice that along the slant to the corners; far away hardly any.
  assert.ok(px > 8000 && px < 70000, String(px))
})

test('sizes are powers of two inside the limits', () => {
  assert.equal(roundSize(1), 512)
  assert.equal(roundSize(1024), 1024)
  assert.equal(roundSize(1060), 1024, 'a hair over stays')
  assert.equal(roundSize(1200), 2048)
  assert.equal(roundSize(99999), 8192)
  assert.equal(roundSize(99999, 512, 5000), 4096, 'a limit that is no power of two counts as the one below')
  const before = { ...limits() }
  setLimits({ maxTexture: 2048 })
  const near = facing(100, 5)
  assert.equal(textureSizeFor(near.mesh, near.view), 2048)
  setLimits({ maxTexture: 8192, videoMB: 400 })
  // Half of 400 MB holds one 4096 px picture with its mipmaps (85 MB), not one of 8192.
  assert.equal(textureSizeFor(near.mesh, near.view), 4096)
  assert.equal(textureSizeFor(near.mesh, near.view, 6), 2048)
  setLimits(before)
})

test('squares pack into layers without overlapping', () => {
  const sizes = [1024, 4096, 256, 2048, 2048, 1024, 512, 4096, 256]
  const p = packSquares(sizes)
  assert.equal(p.size, 4096)
  assert.equal(p.layers, 3)
  const cell = 256, n = p.size / cell
  const used = new Set<string>()
  p.places.forEach((at, i) => {
    assert.equal(at.size, sizes[i])
    assert.ok(at.x % at.size === 0 && at.y % at.size === 0 && at.x + at.size <= p.size && at.y + at.size <= p.size)
    for (let y = at.y / cell; y < (at.y + at.size) / cell; y++) for (let x = at.x / cell; x < (at.x + at.size) / cell; x++) {
      const k = `${at.layer}|${x}|${y}`
      assert.ok(!used.has(k) && x < n && y < n, `${k} is used once`)
      used.add(k)
    }
  })
  assert.deepEqual(packSquares([1024, 1024, 1024]).places.map((x) => x.layer), [0, 1, 2])
})

test('over budget, the picture that loses least shrinks first', () => {
  // The first shows at 300 px, the second at 4000: the first gives way.
  assert.deepEqual(fitPictures([{ px: 300, size: 2048 }, { px: 4000, size: 2048 }, { px: 4000, size: 2048 }], layerBytes(3, 2048) - 1), [1024, 1024, 2048])
  // What one step freed too much is given back: both end at 2048, not one at 512.
  assert.deepEqual(fitPictures([{ px: 300, size: 4096 }, { px: 4000, size: 4096 }], layerBytes(1, 4096) * 1.5), [2048, 2048])
  const three = fitPictures([{ px: 300, size: 4096 }, { px: 4000, size: 4096 }, { px: 900, size: 2048 }], 64 * MB)
  assert.ok(layerBytes(packSquares(three).layers, packSquares(three).size) <= 64 * MB)
  assert.ok(three[1] >= three[2] && three[2] >= three[0], JSON.stringify(three))
  // Enough room: nothing changes.
  assert.deepEqual(fitPictures([{ px: 1, size: 4096 }], 64 * MB), [4096])
  // Never below the least, even with no room at all.
  assert.deepEqual(fitPictures([{ px: 1, size: 1024 }, { px: 1, size: 1024 }], 0), [512, 512])
  // Without shared layers one large picture makes every layer large.
  const plain = fitPictures([{ px: 4000, size: 4096 }, { px: 1000, size: 1024 }, { px: 1000, size: 1024 }], 64 * MB, { cells: false })
  assert.equal(Math.max(...plain), 2048)
})

test('a picture number survives the trip through a 32-bit float', () => {
  const f = new Float32Array(1)
  for (const size of [256, 512, 1024, 2048, 4096, 8192]) {
    for (const at of [{ layer: 0, x: 0, y: 0, size }, { layer: 1900, x: 8192 - size, y: 8192 - size, size }]) {
      const code = placeCode(at, 8192)
      f[0] = code
      assert.equal(f[0], code)
      const k = (code >> 11) & 7
      assert.equal(code & 2047, at.layer)
      if (size === 8192) assert.ok(code < 2048)
      else assert.deepEqual([8192 >> k, ((code >> 14) & 31) * size, ((code >> 19) & 31) * size], [size, at.x, at.y])
    }
  }
})

test('the library writes its picture numbers where the stack expects them', () => {
  const m = new MeshPhysicalMaterial() as unknown as Record<string, unknown> & { uuid: string }
  const textures = Object.keys(PICTURE_FIELDS).map((k) => (m[k] = new Texture()) as Texture)
  const plain = new MeshPhysicalMaterial()
  const table = new MaterialsTexture()
  table.updateFrom([plain, m], textures)
  const d = table.image.data as Float32Array
  Object.keys(PICTURE_FIELDS).forEach((k, i) => {
    assert.equal(d[PICTURE_FIELDS[k]], -1, `${k} of a material without pictures`)
    assert.equal(d[MATERIAL_FLOATS + PICTURE_FIELDS[k]], i, k)
  })
  writeCodes(d, [plain, m], textures.map((_, i) => 5000 + i))
  const used = ['map', 'alphaMap', 'metalnessMap', 'roughnessMap', 'normalMap', 'emissiveMap']
  Object.keys(PICTURE_FIELDS).forEach((k, i) => assert.equal(d[MATERIAL_FLOATS + PICTURE_FIELDS[k]], used.includes(k) ? 5000 + i : -1, k))
  assert.equal(d[PICTURE_FIELDS.map], -1)
})

test("the tracer's shader reads every picture through the stack", () => {
  const at = join(process.cwd(), 'node_modules', 'three-gpu-pathtracer', 'src', 'materials', 'pathtracing')
  const text = ['PhysicalPathTracingMaterial.js', 'glsl/get_surface_record_function.glsl.js', 'glsl/attenuate_hit_function.glsl.js'].map((f) => readFileSync(join(at, f), 'utf8')).join('\n')
  const out = patchReads(text)
  assert.ok(out)
  assert.equal(out.match(/stackPicture\( uvPrime/g)!.length, 9, 'the kinds sxpaint has')
  assert.equal(out.match(/vec4\( 1\.0 \)/g)!.length - (text.match(/vec4\( 1\.0 \)/g)?.length ?? 0), 11, 'and the others are gone')
  assert.equal(patchReads(text + 'texture2D( textures, vec3( uv, 1 ) )'), null, 'a read it does not know keeps the plain stack')
})

test('a ball needs about its diameter over a third of its map', () => {
  const g = new SphereGeometry(0.5, 64, 32)
  const mesh = new Mesh(g)
  mesh.scale.setScalar(100)
  mesh.updateMatrixWorld()
  const { view } = facing(1, 200)
  // 250 px across at 2.5 px a unit; the map wraps the 314 unit girth once: about 785 px.
  const px = pixelsFor(mesh, view)
  assert.ok(px > 700 && px < 1100, String(px))
})
