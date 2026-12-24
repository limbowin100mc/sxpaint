// How a surface was worked: brushed, turned on a lathe, blasted, cast,
// hammered, woven from carbon, coloured by heat, tarnished, scratched.
//
// Everything is worked out at each point from where it is on the object, in
// pixels, so it stays sharp however close the camera is, never repeats, and
// needs no texture layout. The quick view and the path tracer run the same
// code (CRAFT_GLSL); this file only holds data, math and shader text.

import { Color, ShaderMaterial, Vector3, type MeshPhysicalMaterial, type Texture } from 'three'
import type { CraftData, CraftKind } from './types'

export const CRAFT_KINDS: { id: CraftKind; label: string; hint: string }[] = [
  { id: 'plain', label: 'Smooth', hint: 'No marks: only heat colours, tarnish or scratches, if any.' },
  { id: 'brushed', label: 'Brushed', hint: 'Fine straight lines along an axis.' },
  { id: 'turned', label: 'Turned', hint: 'Fine rings around an axis, as a lathe leaves them.' },
  { id: 'blasted', label: 'Blasted', hint: 'An even, very fine grain from bead or sand blasting.' },
  { id: 'cast', label: 'Cast', hint: 'The soft lumps of metal poured into a mould.' },
  { id: 'hammered', label: 'Hammered', hint: 'Shallow round dents side by side.' },
  { id: 'twill', label: 'Carbon twill', hint: 'Carbon cloth, two over two: the diagonal pattern of car parts.' },
  { id: 'plain-weave', label: 'Carbon plain weave', hint: 'Carbon cloth, one over one: a checkerboard.' },
  { id: 'satin-weave', label: 'Carbon satin weave', hint: 'Carbon cloth, four over one: long smooth threads.' },
  { id: 'unidirectional', label: 'Carbon, one direction', hint: 'All fibres side by side.' },
  { id: 'forged', label: 'Forged carbon', hint: 'Short chips of fibre pressed in every direction.' }
]
const KINDS = CRAFT_KINDS.map((k) => k.id)
export const isWeave = (k: CraftKind): boolean => KINDS.indexOf(k) >= 6
const AXES = ['x', 'y', 'z'] as const

/** The size of the marks when none is given, as a share of the object's size: line spacing, dent or thread width. */
const SHARE: Record<CraftKind, number> = {
  plain: 0.02, brushed: 0.007, turned: 0.007, blasted: 0.0013, cast: 0.025, hammered: 0.09,
  twill: 0.03, 'plain-weave': 0.03, 'satin-weave': 0.03, unidirectional: 0.03, forged: 0.09
}
const DEPTH: Record<CraftKind, number> = {
  plain: 0, brushed: 0.35, turned: 0.35, blasted: 0.4, cast: 0.4, hammered: 0.5,
  twill: 0.5, 'plain-weave': 0.5, 'satin-weave': 0.5, unidirectional: 0.35, forged: 0.3
}

/** Checks craft data from a caller or a file. */
export function cleanCraft(input: unknown, color: (c: string, field: string) => string): CraftData {
  const at = 'material.craft'
  if (typeof input !== 'object' || Array.isArray(input) || !input) throw new Error(`${at} must be an object such as { kind: "brushed" }, or null to take it off.`)
  const d = input as Record<string, unknown>
  const known = ['kind', 'axis', 'size', 'depth', 'angle', 'uv', 'heat', 'tarnish', 'tarnishColor', 'scratches', 'seed']
  const extra = Object.keys(d).find((k) => !known.includes(k))
  if (extra) throw new Error(`${at} has no setting "${extra}". It takes: ${known.join(', ')}.`)
  const kind = (d.kind ?? 'plain') as CraftKind
  if (!KINDS.includes(kind)) throw new Error(`${at}.kind must be one of: ${KINDS.join(', ')}.`)
  const out: CraftData = { kind }
  if (d.axis !== undefined && d.axis !== null) {
    if (!AXES.includes(d.axis as 'x')) throw new Error(`${at}.axis must be x, y or z.`)
    out.axis = d.axis as 'x'
  }
  const ranges: [Exclude<keyof CraftData, 'kind' | 'axis' | 'tarnishColor'>, number, number][] = [
    ['size', 0.01, 100000], ['depth', 0, 1], ['angle', -360, 360], ['uv', 0, 1e6], ['heat', 0, 1], ['tarnish', 0, 1], ['scratches', 0, 1], ['seed', 0, 10000]
  ]
  for (const [key, lo, hi] of ranges) {
    const v = d[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${at}.${key} must be a number.`)
    out[key] = Math.max(lo, Math.min(hi, v))
  }
  if (d.tarnishColor !== undefined && d.tarnishColor !== null) {
    if (typeof d.tarnishColor !== 'string') throw new Error(`${at}.tarnishColor must be a colour.`)
    out.tarnishColor = color(d.tarnishColor, `${at}.tarnishColor`)
  }
  return out
}

/** Shapes that stand on their y axis: turning goes around that. */
const UPRIGHT = new Set(['cylinder', 'cone', 'capsule', 'lathe', 'sphere', 'pyramid', 'prism', 'tube', 'bottle', 'vase'])

/**
 * The numbers the shader reads, five times three. `size`: the object's size in
 * pixels now (materials.ts glassSize); `k`: how much it grew since the
 * settings were given.
 */
export function craftNumbers(c: CraftData, size: number, k = 1, shape?: string): Float32Array {
  const axis = c.axis ? AXES.indexOf(c.axis) : c.kind === 'turned' ? (UPRIGHT.has(shape ?? '') ? 1 : 2) : c.kind === 'plain' ? 1 : 0
  const tarnish = new Color(c.tarnishColor ?? '#4a4038')
  return new Float32Array([
    KINDS.indexOf(c.kind), axis, Math.max(1e-3, c.size !== undefined ? c.size * k : size * SHARE[c.kind]),
    c.depth ?? DEPTH[c.kind], ((c.angle ?? 0) * Math.PI) / 180, c.uv ?? 0,
    c.heat ?? 0, c.tarnish ?? 0, c.seed ?? 0,
    tarnish.r, tarnish.g, tarnish.b,
    Math.max(1, size), c.scratches ?? 0, 0
  ])
}

/**
 * sxCraft: what the work does to a point. Everything is in the object's own
 * axes: p from its centre in pixels, n the smooth normal, U and V the texture
 * directions. foot: the pixels a screen pixel covers (0 when many samples
 * settle it): marks finer than that turn into roughness instead of flicker.
 * along comes back as the direction highlights stretch in, tilt as what to add to the normal.
 */
export const CRAFT_GLSL = /* glsl */ `
	float sxH1( vec2 p ) {

		vec3 q = fract( vec3( p.xyx ) * 0.1031 );
		q += dot( q, q.yzx + 33.33 );
		return fract( ( q.x + q.y ) * q.z );

	}

	vec3 sxH3( vec3 p ) {

		p = fract( p * vec3( 0.1031, 0.1030, 0.0973 ) );
		p += dot( p, p.yxz + 33.33 );
		return fract( ( p.xxy + p.yxx ) * p.zyx );

	}

	// Smooth 3D noise: its slope in xyz, its value (0 to 1) in w.
	vec4 sxNoise( vec3 p ) {

		vec3 i = floor( p ), f = fract( p );
		vec3 u = f * f * ( 3.0 - 2.0 * f ), du = 6.0 * f * ( 1.0 - f );
		float a = sxH3( i ).x, b = sxH3( i + vec3( 1, 0, 0 ) ).x, c = sxH3( i + vec3( 0, 1, 0 ) ).x, d = sxH3( i + vec3( 1, 1, 0 ) ).x;
		float e = sxH3( i + vec3( 0, 0, 1 ) ).x, g = sxH3( i + vec3( 1, 0, 1 ) ).x, h = sxH3( i + vec3( 0, 1, 1 ) ).x, k = sxH3( i + vec3( 1 ) ).x;
		float k1 = b - a, k2 = c - a, k3 = e - a, k4 = a - b - c + d, k5 = a - c - e + h, k6 = a - b - e + g, k7 = - a + b + c - d + e - g - h + k;
		return vec4(
			du * ( vec3( k1, k2, k3 ) + u.yzx * vec3( k4, k5, k6 ) + u.zxy * vec3( k6, k4, k5 ) + k7 * u.yzx * u.zxy ),
			a + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y + k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z
		);

	}

	float sxFbm( vec3 p ) {

		float sum = 0.0, part = 0.53;
		for ( int j = 0, l = p.x < 1e9 ? 4 : 0; j < l; j ++ ) { sum += sxNoise( p ).w * part; p = p * 2.03 + 7.1; part *= 0.5; }
		return sum;

	}

	// The slope of fine lines side by side at c; each breaks off somewhere along l.
	float sxLines( float c, float l, float seed ) {

		float i = floor( c ), f = c - i;
		float a = sxH1( vec2( i, floor( l + 17.0 * sxH1( vec2( i, seed ) ) ) + seed ) );
		float b = sxH1( vec2( i + 1.0, floor( l + 17.0 * sxH1( vec2( i + 1.0, seed ) ) ) + seed ) );
		return ( b - a ) * 6.0 * f * ( 1.0 - f );

	}

	// How much of a mark this wide is still seen.
	float sxSeen( float width, float foot ) {

		return clamp( 1.6 - foot / width, 0.0, 1.0 );

	}

	// Colours steel and titanium take on as they get hotter.
	vec3 sxTemper( float h ) {

		vec3 c = mix( vec3( 1.0 ), vec3( 1.0, 0.76, 0.36 ), smoothstep( 0.18, 0.36, h ) );
		c = mix( c, vec3( 0.72, 0.36, 0.20 ), smoothstep( 0.36, 0.50, h ) );
		c = mix( c, vec3( 0.40, 0.16, 0.44 ), smoothstep( 0.50, 0.62, h ) );
		c = mix( c, vec3( 0.10, 0.17, 0.62 ), smoothstep( 0.62, 0.76, h ) );
		return mix( c, vec3( 0.36, 0.60, 0.78 ), smoothstep( 0.76, 1.0, h ) );

	}

	void sxCraft(
		vec3 p, vec3 n, vec2 uv, vec3 U, vec3 V, vec3 c0, vec3 c1, vec3 c2, vec3 c3, vec3 c4, float foot,
		inout vec3 color, inout float metal, inout float rough, inout vec3 along, out vec3 tilt
	) {

		tilt = vec3( 0.0 );
		int kind = int( c0.x + 0.5 );
		float size = c0.z, depth = c1.x, seed = c2.z, span = c4.x, lost = 0.0;
		vec3 way = c0.y < 0.5 ? vec3( 1, 0, 0 ) : ( c0.y < 1.5 ? vec3( 0, 1, 0 ) : vec3( 0, 0, 1 ) );
		vec3 m = abs( n );

		// The two flat directions of the side of the object this point faces.
		vec3 bu = m.z >= max( m.x, m.y ) ? vec3( 1, 0, 0 ) : ( m.x > m.y ? vec3( 0, 0, 1 ) : vec3( 1, 0, 0 ) );
		vec3 bv = m.z >= max( m.x, m.y ) ? vec3( 0, 1, 0 ) : ( m.x > m.y ? vec3( 0, 1, 0 ) : vec3( 0, 0, 1 ) );

		if ( kind == 1 ) {

			// Straight lines, turned by the angle; a side that faces along them takes the next axis.
			vec3 g = abs( dot( way, n ) ) > 0.9 ? way.yzx : way;
			g = normalize( g - n * dot( g, n ) );
			vec3 x = cross( n, g );
			float s = sin( c1.y ), c = cos( c1.y );
			vec3 g2 = g * c + x * s;
			x = x * c - g * s;
			// Read off the flat side, so a curved one keeps its lines parallel.
			vec3 fx = normalize( abs( dot( x, bu ) ) > abs( dot( x, bv ) ) ? bu * sign( dot( x, bu ) ) : bv * sign( dot( x, bv ) ) );
			if ( abs( s ) > 0.01 ) fx = x;
			float a = dot( p, fx ) / size, l = dot( p, g2 ) / ( size * 90.0 );
			float seen = sxSeen( size, foot );
			float t = sxLines( a, l, seed ) + 0.6 * sxLines( a * 2.7, l * 1.7, seed + 5.0 ) + 0.7 * sxLines( a * 0.31, l * 0.4, seed + 9.0 );
			tilt = x * t * depth * 0.22 * seen;
			lost = depth * 0.10 * ( 1.0 - seen );
			color *= 1.0 + 0.16 * depth * ( sxH1( vec2( floor( a ), floor( l + 17.0 * sxH1( vec2( floor( a ), seed ) ) ) + seed ) ) - 0.5 ) * seen;
			along = x;

		} else if ( kind == 2 ) {

			vec3 r = p - way * dot( p, way );
			float R = length( r );
			vec3 round = cross( way, r );
			round -= n * dot( n, round );
			if ( dot( round, round ) > 1e-8 ) {

				round = normalize( round );
				vec3 x = cross( n, round );
				float a = ( abs( dot( n, way ) ) > 0.7 ? R : dot( p, way ) ) / size;
				float seen = sxSeen( size, foot );
				// The tool's even groove, and the unevenness of the cut.
				float t = 0.55 * sin( a * 2.0 * PI ) + sxLines( a * 1.7, 0.0, seed ) + 0.6 * sxLines( a * 0.23, 0.0, seed + 3.0 );
				tilt = x * t * depth * 0.14 * seen;
				lost = depth * 0.10 * ( 1.0 - seen );
				rough *= 1.0 + 0.25 * depth * ( sxH1( vec2( floor( a * 0.23 ), seed + 21.0 ) ) - 0.5 );
				along = x;

			}

		} else if ( kind == 3 || kind == 4 ) {

			// Grain in layers of noise: two for blasting, three for casting. One loop, or the driver writes each out.
			bool poured = kind == 4;
			vec3 widths = poured ? vec3( 1.0, 0.42, 0.13 ) : vec3( 1.0, 2.3, 1.0 ), parts = poured ? vec3( 0.32, 0.24, 0.30 ) : vec3( 0.28, 0.20, 0.0 );
			for ( int j = 0, l = kind - 1; j < l; j ++ ) {

				float wide = size * widths[ j ], seen = sxSeen( wide, foot );
				vec4 g = sxNoise( p / wide + seed + 5.0 * float( j ) );
				tilt += g.xyz * parts[ j ] * depth * seen;
				lost += parts[ j ] * 0.4 * depth * ( 1.0 - seen );
				if ( poured && j == 1 ) color *= 1.0 - 0.22 * depth * g.w;

			}

		} else if ( kind == 5 ) {

			// Each point belongs to the nearest blow and leans toward its middle.
			vec3 q = p / size + seed, i = floor( q );
			float best = 1e9, next = 1e9;
			vec3 to = vec3( 0.0 );
			// The count comes from the data, so the driver doesn't write the loop out 27 times (it took a minute to compile).
			for ( int j = 0, l = kind * 5 + 2; j < l; j ++ ) {

				vec3 cell = i + vec3( j % 3 - 1, ( j / 3 ) % 3 - 1, j / 9 - 1 );
				vec3 d = cell + sxH3( cell ) * 0.86 - q;
				// Flat on the surface: blows deeper inside don't cut through.
				float off = dot( d, n );
				d -= n * off;
				float far = dot( d, d ) + off * off * 0.35;
				if ( far < best ) { next = best; best = far; to = d; } else next = min( next, far );

			}
			// The ridge between two dents is rounded, not a crease.
			tilt = to * depth * 1.15 * smoothstep( 0.0, 0.30, sqrt( next ) - sqrt( best ) );

		} else if ( kind >= 6 ) {

			// Cloth: by the texture layout when it has a scale, else flat on each side of the object.
			bool laid = c1.z > 0.0;
			vec3 du = laid ? U : normalize( bu - n * dot( bu, n ) ), dv = laid ? V : normalize( bv - n * dot( bv, n ) );
			vec2 q = ( laid ? uv * c1.z : vec2( dot( p, bu ), dot( p, bv ) ) ) / size;
			float s = sin( c1.y ), c = cos( c1.y );
			q = vec2( q.x * c + q.y * s, q.y * c - q.x * s );
			// Laid by hand: threads wander a little, together with their neighbours.
			if ( kind < 9 ) q += ( vec2( sxNoise( vec3( q * 0.23, seed + 3.0 ) ).w, sxNoise( vec3( q * 0.23, seed + 57.0 ) ).w ) - 0.5 ) * 0.2;
			vec3 tu = du * c + dv * s, tv = dv * c - du * s;
			float seen = sxSeen( size, foot ), fine = sxSeen( size / 18.0, foot );

			if ( kind == 10 ) {

				// Chips lie over one another: the highest that covers the point is seen.
				vec2 i = floor( q );
				float top = - 1.0, turn = 0.0, tone = 0.5, edge = 0.0;
				vec2 at = vec2( 0.0 );
				for ( int j = 0, l = kind * 2 + 5; j < l; j ++ ) {

					vec2 cell = i + vec2( j % 5 - 2, j / 5 - 2 );
					vec3 h = sxH3( vec3( cell, seed + 3.0 ) );
					vec3 h2 = sxH3( vec3( cell, seed + 47.0 ) );
					vec2 d = q - ( cell + h.xy );
					float w = h.z * 2.0 * PI;
					vec2 e = vec2( d.x * cos( w ) + d.y * sin( w ), d.y * cos( w ) - d.x * sin( w ) );
					// Torn, not cut: the outline wanders a little.
					float wide = max( abs( e.x ) / ( 0.9 + 0.6 * h2.x ), abs( e.y + 0.05 * sin( e.x * 9.0 + h2.z * 20.0 ) ) / ( 0.30 + 0.25 * h2.y ) );
					if ( wide < 1.0 && h2.z > top ) { top = h2.z; turn = w; tone = h2.x; edge = wide; at = e; }

				}
				vec3 thread = tu * cos( turn ) + tv * sin( turn );
				along = cross( n, thread );
				float fibre = sxLines( at.y * 40.0, at.x * 1.5, floor( top * 977.0 ) );
				tilt = ( along * ( at.y * 0.10 + fibre * 0.10 * fine ) + thread * ( tone - 0.5 ) * 0.12 ) * depth * seen;
				color *= mix( 1.0, ( 0.35 + 1.3 * tone * tone ) * mix( 1.0, 0.45, smoothstep( 0.90, 1.0, edge ) ), seen * min( 1.0, depth / 0.3 ) );

			} else {

				vec2 i = floor( q ), f = q - i;
				// Which thread is on top here, and how far along its visible stretch the point is.
				bool up = true;
				float l = 0.5;
				if ( kind == 6 ) { float k = mod( i.x + i.y, 4.0 ); up = k < 1.5; l = up ? ( k + f.y ) * 0.5 : ( k - 2.0 + f.x ) * 0.5; }
				else if ( kind == 7 ) { up = mod( i.x + i.y, 2.0 ) < 0.5; l = up ? f.y : f.x; }
				else if ( kind == 8 ) { float k = mod( 2.0 * i.x + i.y, 5.0 ); up = k > 0.5; l = up ? ( k - 1.0 + f.y ) * 0.25 : f.x; }
				vec3 thread = up ? tv : tu;
				along = up ? tu : - tv;
				float a = ( up ? f.x : 1.0 - f.y ) - 0.5;
				float row = up ? i.x : i.y + 911.0;
				float run = kind == 9 ? 0.0 : floor( ( up ? i.y : i.x ) * 0.5 );
				float e = l - 0.5;
				// A thread is a flat bundle: domed across, diving under its neighbours at both ends.
				float dome = kind == 9 ? 0.25 : 1.0;
				float dive = kind == 9 ? 0.0 : 16.0 * e * e * e + 0.5 * e;
				float fibre = sxLines( a * 22.0, ( up ? q.y : q.x ) * 0.12, row * 3.0 + seed ) + 0.6 * sxLines( a * 51.0, ( up ? q.y : q.x ) * 0.3, row * 7.0 + seed );
				tilt = ( along * ( dome * ( a * 0.42 + a * a * a * 1.6 ) + fibre * 0.13 * fine ) + thread * dive * 0.13 ) * depth * seen;
				float tone = 0.72 + 0.50 * sxH1( vec2( row, run + seed ) ) + 0.55 * ( sxH1( vec2( floor( a * 22.0 ), row + seed ) ) - 0.5 ) * fine;
				float gap = kind == 9 ? smoothstep( 0.485, 0.5, abs( a ) ) * 0.4 : max( smoothstep( 0.43, 0.5, abs( a ) ), 0.8 * smoothstep( 0.45, 0.5, abs( e ) ) );
				color *= mix( 1.0, tone * mix( 1.0, 0.14, gap ), seen );
				rough = mix( rough, min( 1.0, rough + 0.25 ), gap * seen );

			}
			lost = 0.10 * depth * ( 1.0 - seen );

		}

		if ( c4.y > 0.0 ) {

			// Scratches: a few fine lines in every direction, each a short stretch.
			vec2 q = vec2( dot( p, bu ), dot( p, bv ) ) / span;
			for ( int k = 0, m5 = kind >= 0 ? 5 : 0; k < m5; k ++ ) {

				float w = 2.399 * float( k ) + seed, s = sin( w ), c = cos( w );
				vec2 e = vec2( q.x * c + q.y * s, q.y * c - q.x * s ) * vec2( 4.0, 16.0 + 14.0 * float( k ) );
				float row = floor( e.y ), h = sxH1( vec2( row, floor( e.x + 9.0 * sxH1( vec2( row, seed + float( k ) ) ) ) + 31.0 * float( k ) ) );
				float d = ( fract( e.y ) - 0.5 ) * 9.0;
				float cut = step( 1.0 - 0.35 * c4.y, h ) * exp( - d * d * 4.0 ) * sxSeen( span / ( 130.0 + 110.0 * float( k ) ), foot );
				tilt += ( bv * c - bu * s ) * d * cut * 0.8;
				rough = mix( rough, max( rough, 0.32 ), cut * 0.6 );

			}
			// Handling dulls it unevenly.
			rough = clamp( rough + 0.16 * c4.y * ( sxFbm( p / span * 5.0 + seed + 13.0 ) - 0.35 ), 0.0, 1.0 );

		}

		if ( c2.x > 0.0 ) {

			float h = clamp( dot( p, way ) / span * 0.9 + 0.5 + 0.10 * ( sxFbm( p / span * 3.0 + seed ) - 0.5 ), 0.0, 1.0 ) * c2.x;
			color *= sxTemper( h );

		}

		if ( c2.y > 0.0 ) {

			float t = sxFbm( p / span * 6.0 + seed + 29.0 );
			float edge = t - 0.80 + 0.68 * c2.y, over = smoothstep( 0.0, 0.16, edge );
			// The metal dulls and darkens first; the crust on it is older in some places than in others.
			float dull = smoothstep( -0.45, 0.02, edge );
			float age = sxFbm( p / span * 31.0 + seed + 71.0 );
			color = mix( color * mix( vec3( 1.0 ), vec3( 0.34, 0.27, 0.22 ), dull ), c3 * mix( vec3( 0.30, 0.27, 0.27 ), vec3( 1.55, 1.40, 1.25 ), age * age * ( 3.0 - 2.0 * age ) ), over );
			rough = mix( rough, max( rough, 0.42 ), dull );
			metal = mix( metal, 0.0, over * 0.85 );
			rough = mix( rough, 0.72, over );
			tilt += over * depth * 0.2 * sxNoise( p / ( span * 0.012 ) + seed ).xyz * sxSeen( span * 0.012, foot );

		}

		rough = clamp( rough + lost, 0.0, 1.0 );
		tilt -= n * dot( tilt, n );

	}
`

// ── In the raster views ────────────────────────────────────────────────────

/** SX_FOOT: how wide a pixel counts when marks are faded out for being too fine. */
export const CRAFT_VARYINGS = '#ifndef SX_FOOT\n#define SX_FOOT 0.7\n#endif\nvarying vec3 vSxP;\nvarying vec3 vSxX;\nvarying vec3 vSxY;'

/** After three.js has `transformed`: the point in pixels and the object's axes in view space. */
export const CRAFT_VERTEX = `vSxP = transformed * vec3( length( modelMatrix[ 0 ].xyz ), length( modelMatrix[ 1 ].xyz ), length( modelMatrix[ 2 ].xyz ) );
	vSxX = normalize( ( modelViewMatrix * vec4( 1.0, 0.0, 0.0, 0.0 ) ).xyz );
	vSxY = normalize( ( modelViewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );`

/** Runs sxCraft on three.js's own variables: nonPerturbedNormal, diffuseColor, metalnessFactor and roughnessFactor. */
export const CRAFT_EVAL = `mat3 sxAxes = mat3( normalize( vSxX ), normalize( vSxY ), normalize( cross( vSxX, vSxY ) ) );
	vec3 sxN = nonPerturbedNormal * sxAxes, sxAlong = vec3( 0.0 ), sxTilt;
	vec3 sxPx = dFdx( vSxP ), sxPy = dFdy( vSxP );
	vec2 sxUx = dFdx( vUv ), sxUy = dFdy( vUv );
	vec3 sxA = cross( sxPy, sxN ), sxB = cross( sxN, sxPx );
	vec3 sxU = sxA * sxUx.x + sxB * sxUy.x, sxV = sxA * sxUx.y + sxB * sxUy.y;
	sxU = dot( sxU, sxU ) > 0.0 ? normalize( sxU ) : vec3( 1.0, 0.0, 0.0 );
	sxV = dot( sxV, sxV ) > 0.0 ? normalize( sxV ) : vec3( 0.0, 1.0, 0.0 );
	sxCraft( vSxP, sxN, vUv, sxU, sxV, uSxCraft[ 0 ], uSxCraft[ 1 ], uSxCraft[ 2 ], uSxCraft[ 3 ], uSxCraft[ 4 ],
		SX_FOOT * length( abs( sxPx ) + abs( sxPy ) ), diffuseColor.rgb, metalnessFactor, roughnessFactor, sxAlong, sxTilt );`

/**
 * What the denoiser is told about a worked surface: its colour or its normal
 * with every mark in it, so it keeps them. Which way threads lie shows in the
 * colour too: on carbon that is most of what the eye sees. Dark colours are
 * lifted, or their pattern would be too faint to count.
 */
export function craftGuide(m: MeshPhysicalMaterial, numbers: ArrayLike<number>, which: 'albedo' | 'normal'): ShaderMaterial {
  const uSxCraft = { value: Array.from({ length: 5 }, (_, i) => new Vector3(numbers[i * 3], numbers[i * 3 + 1], numbers[i * 3 + 2])) }
  return new ShaderMaterial({
    side: m.side,
    toneMapped: false,
    uniforms: { uSxCraft, uColor: { value: m.color }, uMap: { value: m.map as Texture | null } },
    // Many shifted pictures are averaged (GUIDE_LOOKS), so finer marks count than in one.
    defines: { SX_FOOT: '0.18', ...(m.map ? { SX_MAP: '' } : {}) },
    vertexShader: `${CRAFT_VARYINGS}
varying vec2 vUv;
varying vec3 vN;
void main() {
	vUv = uv;
	vN = normalMatrix * normal;
	vec3 transformed = position;
	gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
	${CRAFT_VERTEX}
}`,
    fragmentShader: `#define PI 3.141592653589793
${CRAFT_VARYINGS}
varying vec2 vUv;
varying vec3 vN;
uniform vec3 uSxCraft[ 5 ];
uniform vec3 uColor;
uniform sampler2D uMap;
${CRAFT_GLSL}
void main() {
	vec3 nonPerturbedNormal = normalize( gl_FrontFacing ? vN : - vN );
	vec4 diffuseColor = vec4( uColor, 1.0 );
	#ifdef SX_MAP
	diffuseColor.rgb *= texture2D( uMap, vUv ).rgb;
	#endif
	float metalnessFactor = 1.0, roughnessFactor = 0.5;
	${CRAFT_EVAL}
	${which === 'normal'
    ? 'gl_FragColor = vec4( normalize( nonPerturbedNormal + sxAxes * sxTilt ) * 0.5 + 0.5, 1.0 );'
    : `float sxWay = dot( sxAlong, sxAlong ) > 0.0 ? 0.62 + 0.38 * abs( ( sxAxes * sxAlong ).x ) : 1.0;
	gl_FragColor = vec4( sqrt( clamp( diffuseColor.rgb, 0.0, 1.0 ) ) * sxWay, 1.0 );`}
}`
  })
}
