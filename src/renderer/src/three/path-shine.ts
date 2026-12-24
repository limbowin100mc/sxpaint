// Three things three-gpu-pathtracer (0.0.28) leaves out, added to its shader:
//
// - Stretched highlights (anisotropy): brushed and turned metal, carbon
//   fibre, hair-like threads. The library reads none of three.js's anisotropy
//   settings and reflects as wide along the grain as across it.
// - Soft edges: a hard edge catches a thin line of light, as if it were
//   rounded by a radius, without any extra triangles. Around the point that
//   was hit, a few short rays look for the same object's surface; where they
//   find another face, the shading turns toward it.
//
// - Worked surfaces (craft.ts): brushing, turning, hammering, carbon cloth.
//
// Each is compiled in only for scenes that use it (SX_SHINE, SX_EDGE,
// SX_CRAFT), so every other scene keeps its shader, its speed and its exact picture.
//
// The settings travel in slots sxpaint has no other use for: the scale of the
// coat's own relief (a coat is smooth here, whatever the relief under it) and
// the layout of the sheen and iridescence pictures.

import { Matrix4, Vector3, type MeshPhysicalMaterial, type ShaderMaterial } from 'three'
import type { WebGLPathTracer } from 'three-gpu-pathtracer'
import { CRAFT_GLSL } from './craft'

/** A material's floats in the tracer's table (47 pixels). */
export const MATERIAL_FLOATS = 47 * 4

/** Slot values from here on are ours: the library's own scale is 1. */
const MARK = 10
/** Where the coat's relief scale sits in a material's floats. */
export const SHINE_AT = 24

/**
 * Two floats for three settings. x: MARK, plus the strength in thousandths,
 * plus the turn (0 to 1) as the fraction. y: MARK plus the edge radius.
 */
export function packShine(strength: number, angle: number, edge: number): [number, number] {
  const turn = (((angle / (Math.PI * 2)) % 1) + 1) % 1
  // A turn that rounds up to 1 would count as strength.
  return [MARK + Math.round(Math.max(0, Math.min(1, strength)) * 1000) + Math.min(0.9999, turn), MARK + Math.max(0, edge)]
}

/** Puts a path tracer material's grain and edge radius (world px) where the shader reads them. */
export function setShine(m: MeshPhysicalMaterial, edge: number): void {
  if (!(m.anisotropy > 0) && !(edge > 0)) return
  m.clearcoatNormalScale.set(...packShine(m.anisotropy, m.anisotropyRotation, edge))
}

/** Where a worked surface's numbers sit: the picture layouts of sheen colour, sheen roughness, iridescence and its thickness. */
export const CRAFT_AT = 15 * 4 + 18 * 4
/** The last number says there is one. */
const CRAFT_FLAG = CRAFT_AT + 7 * 4 + 2

/** Gives a path tracer material its worked surface: craftNumbers, and where the object's centre and axes are in the world. */
export function setCraft(m: MeshPhysicalMaterial, numbers: Float32Array, world: Matrix4): void {
  const x = new Vector3(), y = new Vector3(), z = new Vector3()
  world.extractBasis(x, y, z)
  const at = new Vector3().setFromMatrixPosition(world)
  const out = [...at.toArray(), ...x.normalize().toArray(), ...y.normalize().toArray(), ...numbers]
  out[23] = 1
  m.userData.craftFloats = out
}

/** Puts them in the tracer's table, after the library has written it. */
export function writeCraft(data: Float32Array, materials: object[]): void {
  materials.forEach((m, i) => {
    const n = (m as MeshPhysicalMaterial).userData?.craftFloats as number[] | undefined
    // The table is kept from picture to picture: one without must not keep the surface of whatever stood in its row before.
    for (let k = 0; k < 24; k++) data[i * MATERIAL_FLOATS + CRAFT_AT + Math.floor(k / 3) * 4 + (k % 3)] = n ? n[k] : 0
  })
}

/** Whether a material needs to know which way its texture layout runs. */
export const needsTangents = (m: MeshPhysicalMaterial): boolean => !!m.normalMap || m.anisotropy > 0 || !!m.userData.craftFloats

const SURFACE_FROM = 'vec3 clearcoatNormal = baseNormal;'
const COAT_IF = 'if ( material.clearcoatNormalMap != - 1 ) {'
const COAT_READ = /vec3 uvPrime = material\.clearcoatNormalMapTransform \* vec3\( uv, 1 \);\s*vec3 texNormal = texture2D\( textures, vec3\( uvPrime\.xy, material\.clearcoatNormalMap \) \)\.xyz \* 2\.0 - 1\.0;\s*texNormal\.xy \*= material\.clearcoatNormalScale;\s*clearcoatNormal = vTBN \* texNormal;/
const RECORD_FROM = 'surf.volumeParticle = false;'
const LAYOUTS_FROM = ['sheenColorMap', 'sheenRoughnessMap', 'iridescenceMap', 'iridescenceThicknessMap'].map((k) => `m.${k}Transform = m.${k} == - 1 ?`)
const BASIS_FROM = 'surf.normalBasis = getBasisFromNormal( surf.normal );'
const FIELDS_FROM = 'float specularIntensity;\n\t};'
const SAMPLE_FROM = 'scatterRec = bsdfSample( - ray.direction, surf );'
const HITS_FROM = 'void main() {'
const BSDF_FROM = '// specular\n\tfloat specularEval('
const EVAL_FROM = `float G = ggxShadowMaskG2( wi, wo, roughness );
		float D = ggxDistribution( wh, roughness );
		float G1 = ggxShadowMaskG1( incidentTheta, roughness );`
const DIRECTION_FROM = `// sample ggx vndf distribution which gives a new normal
		float roughness = surf.filteredRoughness;
		vec3 halfVector = ggxDirection(
			wo,
			vec2( roughness ),
			rand2( 12 )
		);`

/** Smith's shadowing and the GGX distribution with a roughness for each direction (Heitz 2014, equations 86 and 72). */
const STRETCHED = /* glsl */ `
	#if SX_SHINE
	float sxLambda( vec3 w, vec2 a ) {

		float z2 = max( w.z * w.z, 1e-7 );
		return ( - 1.0 + sqrt( 1.0 + ( a.x * a.x * w.x * w.x + a.y * a.y * w.y * w.y ) / z2 ) ) * 0.5;

	}

	float sxStretched( vec3 h, vec2 a ) {

		vec3 v = vec3( h.xy / a, h.z );
		float d = dot( v, v );
		return 1.0 / ( PI * a.x * a.y * d * d );

	}
	#endif
`

/** How many short rays look around a point for the soft edge. */
const EDGE_RAYS = 4

const SOFT_EDGE = /* glsl */ `
	#if SX_EDGE
	// The first hit within reach, without the library's way of starting at infinity.
	bool sxNear( vec3 origin, vec3 direction, float reach, out uvec4 faceIndices, out vec3 barycoord, out float side ) {

		int pointer = 0;
		uint stack[ BVH_STACK_DEPTH ];
		stack[ 0 ] = 0u;
		float nearest = reach, boxDist, dist;
		vec3 faceNormal;
		bool found = false;
		while ( pointer > - 1 && pointer < BVH_STACK_DEPTH ) {

			uint node = stack[ pointer ];
			pointer --;
			if ( ! intersectsBVHNodeBounds( origin, direction, bvh.bvhBounds, node, boxDist ) || boxDist > nearest ) continue;
			uvec2 info = uTexelFetch1D( bvh.bvhContents, node ).xy;
			if ( bool( info.x & 0xffff0000u ) ) {

				found = intersectTriangles( bvh.position, bvh.index, info.y, info.x & 0x0000ffffu, origin, direction, nearest, faceIndices, faceNormal, barycoord, side, dist ) || found;

			} else {

				bool forth = direction[ info.x & 0x0000ffffu ] >= 0.0;
				uint left = node + 1u, right = node + info.y;
				stack[ ++ pointer ] = forth ? right : left;
				stack[ ++ pointer ] = forth ? left : right;

			}

		}
		return found;

	}

	// The surface's mean direction within the radius: rays go down each of three axes, and every
	// hit counts by how likely the three together were to find it.
	vec3 sxSoftNormal( vec3 p, vec3 n, float radius, uint own ) {

		mat3 frame = getBasisFromNormal( n );
		vec4 q = rand4( 17 );
		vec3 sum = n * 1e-3;
		for ( int k = 0, rays = radius > 0.0 ? ${EDGE_RAYS} : 0; k < rays; k ++ ) {

			vec4 s = fract( q + float( k ) * vec4( 0.6180340, 0.7548777, 0.5698403, 0.4655712 ) );
			vec3 axis = s.x < 0.5 ? frame[ 2 ] : ( s.x < 0.75 ? frame[ 0 ] : frame[ 1 ] );
			vec3 u = s.x < 0.5 ? frame[ 0 ] : ( s.x < 0.75 ? frame[ 1 ] : frame[ 2 ] );
			vec3 v = cross( axis, u );
			if ( s.w < 0.5 ) axis = - axis;
			// From the outside in, along the normal; both ways along the surface.
			if ( s.x < 0.5 ) axis = n;
			float r = radius * sqrt( s.y ), h = sqrt( max( 0.0, radius * radius - r * r ) );
			float turn = 2.0 * PI * s.z;
			uvec4 face;
			vec3 bary;
			float side;
			vec3 from = p + ( u * cos( turn ) + v * sin( turn ) ) * r + axis * h;
			if ( h <= 0.0 || ! sxNear( from, - axis, 2.0 * h, face, bary, side ) || side < 0.0 ) continue;
			if ( uTexelFetch1D( materialIndexAttribute, face.x ).r != own ) continue;
			vec3 found = normalize( textureSampleBarycoord( attributesArray, ATTR_NORMAL, bary, face.xyz ).xyz );
			vec3 share = abs( found * frame );
			sum += found / max( 0.05, 0.25 * share.x + 0.25 * share.y + 0.5 * share.z );

		}
		return normalize( sum );

	}

	// Turns the point's shading from one direction to another, relief and grain included.
	void sxTurn( vec3 a, vec3 b, vec3 wo, inout SurfaceRecord surf ) {

		// Never away from the viewer, which would show as a black line.
		float d = dot( b, wo );
		if ( d < 0.02 ) b = normalize( b + wo * ( 0.02 - d ) );
		float c = dot( a, b );
		if ( c > 0.999999 || c < - 0.9 ) return;
		vec3 v = cross( a, b );
		mat3 K = mat3( 0.0, v.z, - v.y, - v.z, 0.0, v.x, v.y, - v.x, 0.0 );
		mat3 R = mat3( 1.0 ) + K + K * K / ( 1.0 + c );
		surf.normal = normalize( R * surf.normal );
		surf.normalBasis = R * surf.normalBasis;
		surf.normalInvBasis = inverse( surf.normalBasis );
		surf.clearcoatNormal = normalize( R * surf.clearcoatNormal );
		surf.clearcoatBasis = R * surf.clearcoatBasis;
		surf.clearcoatInvBasis = inverse( surf.clearcoatBasis );

	}
	#endif

`

/** The object's own axes and the point in them, then the work, changed in place before the surface is filled in. */
const USE_CRAFT = /* glsl */ `#if SX_CRAFT
		if ( material.iridescenceThicknessMapTransform[ 2 ].y > 0.5 ) {

			mat3 t0 = material.sheenColorMapTransform, t1 = material.sheenRoughnessMapTransform, t2 = material.iridescenceMapTransform, t3 = material.iridescenceThicknessMapTransform;
			mat3 sxAxes = mat3( sxFirst( t0, 1 ), sxFirst( t1, 0 ), vec3( 0.0 ) );
			sxAxes[ 2 ] = cross( sxAxes[ 0 ], sxAxes[ 1 ] );
			vec3 sxP = textureSampleBarycoord( bvh.position, surfaceHit.barycoord, surfaceHit.faceIndices.xyz ).xyz - sxFirst( t0, 0 );
			vec4 sxTan = textureSampleBarycoord( attributesArray, ATTR_TANGENT, surfaceHit.barycoord, surfaceHit.faceIndices.xyz );
			vec3 sxN = clearcoatNormal * surfaceHit.side;
			vec3 sxU = length( sxTan.xyz ) > 0.0 ? normalize( sxTan.xyz ) : sxAxes[ 0 ];
			vec3 sxV = cross( sxN, sxU ) * ( sxTan.w < 0.0 ? - 1.0 : 1.0 );
			vec3 sxGoes = vec3( 0.0 ), sxTilt;
			sxCraft( sxP * sxAxes, sxN * sxAxes, uv, sxU * sxAxes, sxV * sxAxes,
				sxFirst( t1, 1 ), sxFirst( t2, 0 ), sxFirst( t2, 1 ), sxFirst( t3, 0 ), sxFirst( t3, 1 ) * vec3( 1.0, 1.0, 0.0 ), 0.0,
				albedo.rgb, metalness, roughness, sxGoes, sxTilt );
			normal = normalize( normal + sxAxes * sxTilt * surfaceHit.side );
			if ( dot( sxGoes, sxGoes ) > 0.0 ) sxAlong = sxAxes * sxGoes;
			// Lacquer over cloth never dries dead flat: reflections in it ripple a little.
			vec3 sxHow = sxFirst( t1, 1 );
			if ( sxHow.x > 5.5 ) {

				vec3 sxWave = sxNoise( sxP * sxAxes / ( sxHow.z * 2.6 ) + 11.0 ).xyz * 0.0018 + sxNoise( sxP * sxAxes / ( sxHow.z * 0.8 ) + 5.0 ).xyz * 0.0005;
				clearcoatNormal = normalize( clearcoatNormal + sxAxes * sxWave * surfaceHit.side );

			}

		}
		#endif

		`

const ROWS = /* glsl */ `
	#if SX_CRAFT
	// A row of a picture layout, which here holds three plain numbers.
	vec3 sxFirst( mat3 m, int row ) {

		return vec3( m[ 0 ][ row ], m[ 1 ][ row ], m[ 2 ][ row ] );

	}
	${CRAFT_GLSL}
	#endif
`

const USE_EDGE = /* glsl */ `
						#if SX_EDGE
						// Only while the view is sharp: after a rough bounce nobody sees an edge.
						if ( material.clearcoatNormalScale.y > ${MARK}.0 && surfaceHit.side > 0.0 && ! surf.volumeParticle && state.accumulatedRoughness < 0.35 ) {

							vec3 sxPoint = ray.origin + ray.direction * surfaceHit.dist;
							vec3 sxSoft = sxSoftNormal( sxPoint, surf.clearcoatNormal, material.clearcoatNormalScale.y - ${MARK}.0, materialIndex );
							sxTurn( surf.clearcoatNormal, sxSoft, - ray.direction, surf );

						}
						#endif

						`

/** The tracer's shader with all three added, or null when its text isn't what this was written for. */
export function patchShine(shader: string): string | null {
  const src = shader.replace(/\r\n/g, '\n')
  const once = [SURFACE_FROM, COAT_IF, BASIS_FROM, FIELDS_FROM, SAMPLE_FROM, HITS_FROM, BSDF_FROM, EVAL_FROM, DIRECTION_FROM, RECORD_FROM, ...LAYOUTS_FROM]
  if (!once.every((k) => src.split(k).length === 2) || !COAT_READ.test(src)) return null
  let out = src
  for (const k of LAYOUTS_FROM) out = out.replace(k, k.replace('== - 1 ?', '== - 1 && SX_CRAFT == 0 ?'))
  return out
    .replace(RECORD_FROM, `${USE_CRAFT}${RECORD_FROM}`)
    .replace(FIELDS_FROM, `float specularIntensity;

		// roughness along and across the grain
		vec2 sxGrain;
	};`)
    .replace(BSDF_FROM, `${STRETCHED}\n${ROWS}\n\t${BSDF_FROM}`)
    .replace(EVAL_FROM, `#if SX_SHINE
		float G, D, G1;
		if ( surf.sxGrain.x > 0.0 ) {

			float sxO = sxLambda( wo, surf.sxGrain ), sxI = sxLambda( wi, surf.sxGrain );
			G = 1.0 / ( 1.0 + sxO + sxI );
			D = sxStretched( wh, surf.sxGrain );
			G1 = 1.0 / ( 1.0 + sxO );

		} else {

			G = ggxShadowMaskG2( wi, wo, roughness );
			D = ggxDistribution( wh, roughness );
			G1 = ggxShadowMaskG1( incidentTheta, roughness );

		}
		#else
		${EVAL_FROM}
		#endif`)
    .replace(DIRECTION_FROM, DIRECTION_FROM.replace('float roughness = surf.filteredRoughness;', `vec2 sxWide = vec2( surf.filteredRoughness );
		#if SX_SHINE
		if ( surf.sxGrain.x > 0.0 ) sxWide = surf.sxGrain;
		#endif`).replace('vec2( roughness )', 'sxWide'))
    .replace(SURFACE_FROM, `vec3 sxAlong = vec3( 0.0 );
		float sxShine = 0.0;
		${SURFACE_FROM}`)
    // The block that read the coat's relief finds the grain instead.
    .replace(COAT_IF, `#if SX_SHINE
		if ( material.clearcoatNormalScale.x >= ${MARK + 1}.0 ) {`)
    .replace(COAT_READ, `float sxTurnBy = 2.0 * PI * fract( material.clearcoatNormalScale.x );
				sxShine = ( floor( material.clearcoatNormalScale.x ) - ${MARK}.0 ) / 1000.0;
				sxAlong = vTBN * vec3( cos( sxTurnBy ), sin( sxTurnBy ), 0.0 );`)
    .replace('clearcoatNormal *= surfaceHit.side;', '#endif\n\n\t\tclearcoatNormal *= surfaceHit.side;')
    .replace(BASIS_FROM, `${BASIS_FROM}
		surf.sxGrain = vec2( 0.0 );
		#if SX_SHINE
		if ( sxShine > 0.0 ) {

			vec3 sxT = sxAlong - surf.normal * dot( surf.normal, sxAlong ) / dot( surf.normal, surf.normal );
			if ( dot( sxT, sxT ) > 1e-8 ) {

				vec3 sxN = normalize( surf.normal );
				sxT = normalize( sxT );
				surf.normalBasis = mat3( sxT, cross( sxN, sxT ), sxN );
				// As three.js widens it: along the grain toward fully rough, across it as it was.
				surf.sxGrain = vec2(
					applyFilteredGlossy( mix( surf.roughness, 1.0, sxShine * sxShine ), accumulatedRoughness ),
					applyFilteredGlossy( surf.roughness, accumulatedRoughness )
				);
				surf.sxGrain = max( surf.sxGrain, vec2( 1e-3 ) );

			}

		}
		#endif`)
    .replace(SAMPLE_FROM, `${USE_EDGE}${SAMPLE_FROM}`)
    .replace(HITS_FROM, `${SOFT_EDGE}${HITS_FROM}`)
}

type TracerMaterial = ShaderMaterial & {
  materials: { image: { data: Float32Array }; version: number }
  setDefine(name: string, value: number): boolean
}

/** What the scene's materials use, from the floats the shader reads. */
export function shineUsed(data: Float32Array): { shine: boolean; edge: boolean; craft: boolean } {
  let shine = false, edge = false, craft = false
  for (let i = SHINE_AT; i < data.length; i += MATERIAL_FLOATS) {
    shine ||= data[i] >= MARK + 1
    edge ||= data[i + 1] > MARK
    craft ||= data[i - SHINE_AT + CRAFT_FLAG] > 0
  }
  return { shine, edge, craft }
}

/** Adds all three to a tracer. Before ownPictures, which has every picture read its way. */
export function addShine(t: WebGLPathTracer): void {
  const m = (t as unknown as { _pathTracer: { material: TracerMaterial } })._pathTracer.material
  const out = patchShine(m.fragmentShader)
  if (!out) throw new Error('three-gpu-pathtracer has a new shader: look at path-shine.ts.')
  m.fragmentShader = out
  m.defines.SX_SHINE = 0
  m.defines.SX_EDGE = 0
  m.defines.SX_CRAFT = 0
  m.needsUpdate = true
  // The library settles its own switches here, before each compile and draw.
  const settle = m.onBeforeRender
  let seen: { table: unknown; version: number } | null = null
  m.onBeforeRender = function (this: unknown, ...args: Parameters<typeof settle>) {
    settle.apply(m, args)
    if (seen?.table === m.materials && seen.version === m.materials.version) return
    seen = { table: m.materials, version: m.materials.version }
    const used = shineUsed(m.materials.image.data)
    m.setDefine('SX_SHINE', used.shine ? 1 : 0)
    m.setDefine('SX_EDGE', used.edge ? 1 : 0)
    m.setDefine('SX_CRAFT', used.craft ? 1 : 0)
  }
}
