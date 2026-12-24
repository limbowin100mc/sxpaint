// Lights at a distance. A picture of the surroundings is endlessly far away: a
// flat face sees the same spot of it everywhere, so it is all light or all
// dark. A real studio's soft boxes hang a few steps off, and every flat face
// shows a run of light across it. Here the picture lies on a ball round the
// objects (the room), and each point looks at the spot of the ball it would
// really see. The quick view and the path tracer do the same sums.

import { ShaderChunk, ShaderLib, Vector4, type ShaderMaterial, type WebGLProgramParametersWithUniforms } from 'three'
import type { WebGLPathTracer } from 'three-gpu-pathtracer'

/** The room: its middle and its radius, world px. A radius of 0 is endlessly far away. */
export type Room = [number, number, number, number]
export const NO_ROOM: Room = [0, 0, 0, 0]

/** Points further out than this share of the radius (a floor runs on forever) look from nearer in. */
const REACH = 0.8

const ROOM_GLSL = /* glsl */ `
	uniform vec4 sxRoom;

	// Where a point stands in the room, as a share of its radius.
	vec3 sxStand( vec3 p ) {

		vec3 o = ( p - sxRoom.xyz ) / sxRoom.w;
		float l = length( o ) / ${REACH.toFixed(2)};
		return o / sqrt( sqrt( 1.0 + l * l * l * l ) );

	}

	// The spot of the room's wall a point sees in a direction, as a direction from the middle.
	vec3 sxToRoom( vec3 p, vec3 dir, out float ratio ) {

		ratio = 1.0;
		if ( sxRoom.w <= 0.0 ) return dir;
		vec3 o = sxStand( p );
		float b = dot( o, dir ), far = sqrt( b * b + 1.0 - dot( o, o ) ) - b;
		vec3 spot = o + dir * far;
		// How much more of the wall fits in the same angle.
		ratio = far * far / dot( spot, dir );
		return spot;

	}
`

/** Shared by every material of the quick view: a plain array is handed on, not copied. */
const shared = new Float32Array(4)
export const setRoom = (room: Room): void => shared.set(room)

type Uniforms = WebGLProgramParametersWithUniforms['uniforms']

const LOOKS = ['envMapRotation * worldNormal', 'envMapRotation * reflectVec']
const chunk = ShaderChunk.envmap_physical_pars_fragment
if (!LOOKS.every((k) => chunk.split(k).length === 2)) throw new Error('three.js looks up its surroundings in a new way: look at near-light.ts.')
// Standard and physical materials; others (Lambert) that share the text don't know where the point is.
ShaderChunk.envmap_physical_pars_fragment = `#if defined( USE_ENVMAP ) && defined( STANDARD )
${ROOM_GLSL}
	vec3 sxSeenFrom( vec3 dir ) {

		float ratio;
		return sxToRoom( cameraPosition + ( vec4( - vViewPosition, 0.0 ) * viewMatrix ).xyz, dir, ratio );

	}
#else
	#define sxSeenFrom( dir ) ( dir )
#endif
${LOOKS.reduce((s, k) => s.replace(k, k.replace(/\* (\w+)/, '* sxSeenFrom( $1 )')), chunk)}`
;(ShaderLib.physical.uniforms as Uniforms).sxRoom = { value: shared }

const BACKGROUND_FROM = 'vec3 sampleBackground( vec3 direction, vec2 uv ) {'
const SAMPLE_FROM = 'envDirection = invEnvRotation3x3 * envDirection;'
const HIT_FROM = 'float envPdf = sampleEquirect( envRotation3x3 * ray.direction, envColor );'

const roomOf = (t: WebGLPathTracer): ShaderMaterial => (t as unknown as { _pathTracer: { material: ShaderMaterial } })._pathTracer.material

/** Teaches the path tracer about the room. */
export function addRoom(t: WebGLPathTracer): void {
  const m = roomOf(t)
  const src = m.fragmentShader
  if (![BACKGROUND_FROM, SAMPLE_FROM, HIT_FROM].every((k) => src.split(k).length === 2)) throw new Error('three-gpu-pathtracer samples its surroundings in a new way: look at near-light.ts.')
  m.fragmentShader = src
    .replace(BACKGROUND_FROM, `${ROOM_GLSL}\n\t\t\t\t${BACKGROUND_FROM}`)
    // A spot of the wall was picked from the middle: aim at it from here.
    .replace(SAMPLE_FROM, `${SAMPLE_FROM}
			if ( sxRoom.w > 0.0 ) {

				vec3 sxWay = envDirection - sxStand( rayOrigin );
				float sxFar = length( sxWay );
				sxWay /= sxFar;
				envPdf *= sxFar * sxFar / max( 1e-4, dot( envDirection, sxWay ) );
				envDirection = sxWay;

			}`)
    .replace(HIT_FROM, `float sxRatio;
								vec3 sxSpot = sxToRoom( ray.origin, ray.direction, sxRatio );
								float envPdf = sxRatio * sampleEquirect( envRotation3x3 * sxSpot, envColor );`)
  m.uniforms.sxRoom = { value: new Vector4() }
  m.needsUpdate = true
}

export function setTracerRoom(t: WebGLPathTracer, room: Room): void {
  ;(roomOf(t).uniforms.sxRoom.value as Vector4).set(...room)
}
