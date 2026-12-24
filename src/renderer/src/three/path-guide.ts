// What the denoiser is told about a picture, traced instead of drawn. Drawn
// guides show the front of a watch glass, not the movement behind it, and are
// sharp where a lens is not: the denoiser then smears the one and draws false
// edges into the other. Here the path tracer itself walks through clear glass,
// bent as the light is, through the same lens, and writes down the first solid
// thing it meets. Compiled in only for pictures that need it (SX_GUIDE).

import type { MeshPhysicalMaterial, ShaderMaterial } from 'three'
import type { WebGLPathTracer } from 'three-gpu-pathtracer'

/** Samples each traced guide is averaged from. */
export const GUIDE_SAMPLES = 24

const SAMPLE_FROM = 'scatterRec = bsdfSample( - ray.direction, surf );'
const MISS_FROM = 'if ( hitType == NO_HIT ) {'
// The uniform goes in here, ahead of the first function that asks.
const FIRST_FROM = '#define SKIP_SURFACE 0'
const FADED_FROM = 'albedo.a < rand( 3 )'
const FOCUS_FROM = 'vec3 focalPoint = ray.origin + normalize( ray.direction ) * physicalCamera.focusDistance;'

const LIT_FROM = 'gl_FragColor.rgb += directLightContribution( - ray.direction, surf, state, hitPoint );'
const CLOTH_FROM = 'color += sheenColor( wo, wi, halfVector, surf ) * surf.sheen;'

const materialOf = (t: WebGLPathTracer): ShaderMaterial => (t as unknown as { _pathTracer: { material: ShaderMaterial } })._pathTracer.material

/** Glass one looks through, not at. */
export const isClear = (m: MeshPhysicalMaterial): boolean => m.transmission > 0.5 && m.roughness < 0.2

/** Goes in after every other change to the shader: the guides show surfaces as those leave them. */
export function addGuides(t: WebGLPathTracer): void {
  const m = materialOf(t), src = m.fragmentShader
  if (![SAMPLE_FROM, MISS_FROM, FIRST_FROM, FADED_FROM, FOCUS_FROM, LIT_FROM, CLOTH_FROM].every((k) => src.split(k).length === 2)) throw new Error('three-gpu-pathtracer walks its rays in a new way: look at path-guide.ts.')
  m.fragmentShader = src
    // The bounce may point into the thing itself. Lights were then looked for from inside it, and never seen: rough things came out up to half too dark.
    .replace(LIT_FROM, LIT_FROM.replace('hitPoint', 'isBelowSurface && surf.transmission == 0.0 ? stepRayOrigin( ray.origin, ray.direction, surf.faceNormal, surfaceHit.dist ) : hitPoint'))
    // Light that comes in slantwise is spread thinner, on cloth as on anything else.
    .replace(CLOTH_FROM, 'if ( wi.z > 0.0 && surf.sheen > 0.0 ) color += sheenColor( wo, wi, halfVector, surf ) * surf.sheen * wi.z;')
    // A lens is sharp on a plane, not on a ball round it.
    .replace(FOCUS_FROM, 'vec3 focalPoint = ray.origin + normalize( ray.direction ) * physicalCamera.focusDistance / max( 1e-3, dot( normalize( ray.direction ), - normalize( cameraWorldMatrix[ 2 ].xyz ) ) );')
    .replace(FIRST_FROM, `#if SX_GUIDE\n\tuniform int sxGuide;\n\t#endif\n\t${FIRST_FROM}`)
    // The picture sees a half-clear thing in some samples and not in others. In a guide that would be grain, so there it counts unless it is all but gone.
    .replace(FADED_FROM, 'albedo.a <\n\t\t\t#if SX_GUIDE\n\t\t\t( sxGuide > 0 ? 0.1 : rand( 3 ) )\n\t\t\t#else\n\t\t\trand( 3 )\n\t\t\t#endif\n')
    .replace(MISS_FROM, `#if SX_GUIDE
						if ( sxGuide > 0 && hitType == NO_HIT ) {

							gl_FragColor = vec4( 0.0 );
							break;

						}
						#endif

						${MISS_FROM}`)
    .replace(SAMPLE_FROM, `#if SX_GUIDE
						if ( sxGuide > 0 ) {

							if ( material.transmission > 0.5 && material.roughness < 0.2 && ! surf.volumeParticle && state.transmissiveTraversals > 0 ) {

								vec3 sxBent = material.thinFilm ? ray.direction : refract( ray.direction, surf.normal, surf.eta );
								bool sxBack = dot( sxBent, sxBent ) < 0.5;
								if ( sxBack ) sxBent = reflect( ray.direction, surf.normal );
								ray.origin = stepRayOrigin( ray.origin, ray.direction, sxBack ? surf.faceNormal : - surf.faceNormal, surfaceHit.dist );
								ray.direction = normalize( sxBent );
								state.transmissiveTraversals --;
								i --;
								continue;

							}
							gl_FragColor = vec4( sxGuide == 1 ? surf.color : surf.normal * 0.5 + 0.5, 1.0 );
							break;

						}
						#endif

						${SAMPLE_FROM}`)
  m.defines.SX_GUIDE = 0
  m.uniforms.sxGuide = { value: 0 }
  m.needsUpdate = true
}

/** Whether this scene's guides will be traced. */
export function allowGuides(t: WebGLPathTracer, on: boolean): void {
  const m = materialOf(t), v = on ? 1 : 0
  m.uniforms.sxGuide.value = 0
  if (m.defines.SX_GUIDE === v) return
  m.defines.SX_GUIDE = v
  m.needsUpdate = true
}

/** What the tracer draws: 0 the picture, 1 colours, 2 which way surfaces face. */
export function showGuide(t: WebGLPathTracer, which: 0 | 1 | 2): void {
  materialOf(t).uniforms.sxGuide.value = which
}
