// One WebGL renderer shared by every 3D layer. Layers render into it and copy
// the result into their own 2D canvas, so the compositor sees plain pixels.

import {
  Color, MeshPhysicalMaterial, MeshStandardMaterial, NeutralToneMapping, PCFSoftShadowMap,
  PMREMGenerator, SRGBColorSpace, WebGLRenderer, type Material, type Texture
} from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import type { Finish } from './types'

let renderer: WebGLRenderer | null = null
let envMap: Texture | null = null
let maxSize = 8192
let lost = false

export function getRenderer(): WebGLRenderer | null {
  if (renderer) return lost ? null : renderer
  try {
    const canvas = document.createElement('canvas')
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      lost = true
    })
    canvas.addEventListener('webglcontextrestored', () => {
      lost = false
      envMap = null
    })
    renderer = new WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: true,
      premultipliedAlpha: true,
      powerPreference: 'high-performance'
    })
    renderer.setPixelRatio(1)
    renderer.setClearColor(0x000000, 0)
    renderer.outputColorSpace = SRGBColorSpace
    renderer.toneMapping = NeutralToneMapping
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = PCFSoftShadowMap
    const gl = renderer.getContext()
    const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array
    maxSize = Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number, dims[0], dims[1], 8192)
    return renderer
  } catch (err) {
    console.error('[3d] WebGL is unavailable', err)
    renderer = null
    return null
  }
}

/** Largest render target edge supported, so huge canvases render downscaled. */
export function maxRenderSize(): number {
  return maxSize
}

/** Studio reflections used by every scene. */
export function getEnvironment(): Texture | null {
  const r = getRenderer()
  if (!r) return null
  if (!envMap) {
    const pmrem = new PMREMGenerator(r)
    envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    pmrem.dispose()
  }
  return envMap
}

export function makeMaterial(color: string, finish: Finish): Material {
  const c = new Color(color)
  switch (finish) {
    case 'gloss':
      return new MeshPhysicalMaterial({ color: c, roughness: 0.28, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.06 })
    case 'dull-metal':
      return new MeshStandardMaterial({ color: c, roughness: 0.48, metalness: 1 })
    case 'polished-metal':
      return new MeshStandardMaterial({ color: c, roughness: 0.1, metalness: 1 })
    default:
      return new MeshStandardMaterial({ color: c, roughness: 0.86, metalness: 0 })
  }
}
