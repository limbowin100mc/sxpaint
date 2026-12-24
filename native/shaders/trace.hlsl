// sxpaint's own path tracer: one sample per pixel per dispatch, with inline ray
// tracing (DXR 1.1) in a compute shader. The app sends it the scene (tracer.cpp
// keeps it on the card); it adds linear light, rows from the bottom up as WebGL
// has them, plus what the denoiser is told about each pixel.
//
// Built in eight versions (scripts/build-native.mjs), so a scene only carries
// what it uses:
//   SX_CRAFT  worked surfaces: brushed, turned, hammered, carbon cloth (craft.hlsl)
//   SX_EDGE   hard edges that catch the light as if rounded
//   SX_DEEP   subsurface: light that walks about under the skin
//
// craft.hlsl is made from src/renderer/src/three/craft.ts, so the quick view
// and the final picture work surfaces the same way.

#define PI 3.14159265358979
#define FAR 1e30
#define NONE 0xffffffffu

#ifndef SX_CRAFT
#define SX_CRAFT 0
#endif
#ifndef SX_EDGE
#define SX_EDGE 0
#endif
#ifndef SX_DEEP
#define SX_DEEP 0
#endif

// ── The scene ──────────────────────────────────────────────────────────────

// Material flags.
#define SEE_THROUGH 1u   /* opacity counts */
#define PAINTED 2u       /* colours at its corners */
#define FLAT 4u
#define THIN 8u          /* a pane without an inside */
#define MATTE 16u        /* unseen by the camera, but there for the light */
#define CRAFTED 32u
#define LAID 64u         /* needs its texture layout */

struct Material {
  float3 color; int map;
  float3 attenuation; float attenuationDistance;
  float3 emissive; int emissiveMap;
  float3 specularColor; float specular;
  float roughness, metalness, transmission, ior;
  float coat, coatRoughness, opacity, alphaTest;
  int metalMap, roughMap, normalMap, alphaMap;
  float2 normalScale; float grain, grainTurn;
  float3 sheenColor; float sheen;
  float sheenRoughness, film, filmIor, filmThickness;
  int coatMap; uint flags; float edge, density;
  float3 scatter; float pad0;
  float3 look; float pad1;
  // Picture layouts, two rows each: map, metal, rough, normal, emissive, alpha, coat.
  float4 layout[14];
  // Where the worked object is and how it lies, then the work's own numbers (craft.ts craftNumbers).
  float3 centre; float pad2; float3 axisX; float pad3; float3 axisY; float pad4;
  float3 c0; float pad5; float3 c1; float pad6; float3 c2; float pad7; float3 c3; float pad8; float3 c4; float pad9;
};
struct Part { uint geometry, material, indexAt, positionAt, normalAt, uvAt, tangentAt, colorAt, tint; };
struct Light {
  float3 position; uint kind; // 0 panel, 1 disc, 2 spot, 3 sun, 4 bulb
  float3 u; float area; float3 v; float radius;
  float3 emission; float decay; float distance, coneCos, penumbraCos, pad;
};
struct Alias { float keep; uint other; float weight; float pad; };

cbuffer Scene : register(b0) {
  float4x4 cameraWorld, cameraInverse; // for column vectors
  float4 room;                         // near-light.ts: middle and radius
  float4 envRows[3];                   // world to picture
  float4 rect;                         // the part of the frame the camera spans, px
  uint2 size; uint2 envSize;
  uint lights, bounces, envTexels; float envIntensity;
  float lens, focus; uint guideSamples, seedBase;
};
cbuffer Step : register(b1) { uint sampleIndex; uint2 corner; uint pad_; };

RaytracingAccelerationStructure scene : register(t0);
StructuredBuffer<Part> parts : register(t1);
StructuredBuffer<Material> materials : register(t2);
StructuredBuffer<Light> lightList : register(t3);
StructuredBuffer<float4> env : register(t4);
StructuredBuffer<Alias> aliases : register(t5);
RWStructuredBuffer<float4> accum : register(u0);
RWStructuredBuffer<float4> guides : register(u1); // colour, then normal, of each pixel
Texture2D<float4> pictures[] : register(t0, space1);
ByteAddressBuffer geometries[] : register(t0, space2);
SamplerState tiled : register(s0);

#define ROOT "CBV(b0), RootConstants(num32BitConstants=4, b1), SRV(t0), SRV(t1), SRV(t2), SRV(t3), SRV(t4), SRV(t5), UAV(u0), UAV(u1), " \
  "DescriptorTable(SRV(t0, space=1, numDescriptors=unbounded, flags=DESCRIPTORS_VOLATILE)), DescriptorTable(SRV(t0, space=2, numDescriptors=unbounded, flags=DESCRIPTORS_VOLATILE)), " \
  "StaticSampler(s0, filter=FILTER_MIN_MAG_LINEAR_MIP_POINT, addressU=TEXTURE_ADDRESS_WRAP, addressV=TEXTURE_ADDRESS_WRAP)"

// Which rays meet a thing.
#define SOLID 1
#define GLASS 2

// ── Random numbers: shuffled, scrambled Sobol pairs (Burley 2020) ──────────

static uint pixelSeed, dimension;

uint hash(uint x) { x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16; return x; }
uint mixSeed(uint s, uint v) { return hash(s ^ (v * 0x9e3779b9u + (s << 6) + (s >> 2))); }
uint scramble(uint x, uint seed) {
  x = reversebits(x); x += seed; x ^= x * 0x6c50b47cu; x ^= x * 0xb82f1e52u; x ^= x * 0xc7afe638u; x ^= x * 0x8d22f6e6u;
  return reversebits(x);
}
uint sobol1(uint i) {
  uint v = 0x80000000u, r = 0u;
  for (; i; i >>= 1) { if (i & 1u) r ^= v; v ^= v >> 1; }
  return r;
}
float unit(uint x) { return min(float(x) * 2.3283064365386963e-10, 0.99999994); }
float2 rand2() {
  uint seed = mixSeed(pixelSeed, dimension++);
  uint i = scramble(sampleIndex, seed);
  return float2(unit(scramble(reversebits(i), hash(seed ^ 0x51633e2du))), unit(scramble(sobol1(i), hash(seed ^ 0x68bc21ebu))));
}
float rand1() { return rand2().x; }

// ── Small sums ─────────────────────────────────────────────────────────────

float lum(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }
float sq(float x) { return x * x; }
float3 sq(float3 x) { return x * x; }
float pow5(float x) { float y = x * x; return y * y * x; }
float power2(float a, float b) { a *= a; b *= b; return a > 0.0 ? a / (a + b) : 0.0; }
float3x3 basisOf(float3 n) { // rows: along, across, normal
  float s = n.z >= 0.0 ? 1.0 : -1.0, a = -1.0 / (s + n.z), b = n.x * n.y * a;
  return float3x3(float3(1.0 + s * n.x * n.x * a, s * b, -s * n.x), float3(b, s + n.y * n.y * a, -n.y), n);
}
float3 stepOff(float3 p, float3 offset) { float3 a = abs(p); return p + offset * (max(a.x, max(a.y, a.z)) + 1.0) * 1e-4; }
float3 ball(float2 u) { float z = 1.0 - 2.0 * u.x, a = 2.0 * PI * u.y, r = sqrt(saturate(1.0 - z * z)); return float3(r * cos(a), r * sin(a), z); }
float2 disc(float2 u) { float r = sqrt(u.x), a = 2.0 * PI * u.y; return float2(r * cos(a), r * sin(a)); }

// ── Surroundings on a ball round the objects (near-light.ts) ───────────────

float3 stand(float3 p) { float3 o = (p - room.xyz) / room.w; float l = length(o) / 0.8; return o / sqrt(sqrt(1.0 + l * l * l * l)); }
float3 toRoom(float3 p, float3 dir, out float ratio) {
  ratio = 1.0;
  if (room.w <= 0.0) return dir;
  float3 o = stand(p);
  float b = dot(o, dir), away = sqrt(max(0.0, b * b + 1.0 - dot(o, o))) - b;
  float3 spot = o + dir * away;
  ratio = away * away / max(1e-4, dot(spot, dir));
  return spot;
}
float3x3 toPicture() { return float3x3(envRows[0].xyz, envRows[1].xyz, envRows[2].xyz); }
float2 dirToUv(float3 d) { return float2(atan2(d.z, d.x) / (2.0 * PI) + 0.5, 1.0 - acos(clamp(d.y, -1.0, 1.0)) / PI); }
float3 envAt(float2 uv) {
  float2 at = uv * envSize - 0.5, f = frac(at); int2 a = int2(floor(at));
  uint x0 = uint(a.x + int(envSize.x)) % envSize.x, x1 = (x0 + 1u) % envSize.x;
  uint y0 = uint(clamp(a.y, 0, int(envSize.y) - 1)), y1 = uint(clamp(a.y + 1, 0, int(envSize.y) - 1));
  return lerp(lerp(env[y0 * envSize.x + x0].rgb, env[y0 * envSize.x + x1].rgb, f.x), lerp(env[y1 * envSize.x + x0].rgb, env[y1 * envSize.x + x1].rgb, f.x), f.y);
}
// The chance of picking this direction, per steradian. A texel's weight already holds its share of the sphere.
float envPdf(float2 uv) {
  uint2 t = min(uint2(uv * envSize), envSize - 1u);
  return aliases[t.y * envSize.x + t.x].weight * float(envTexels) / (2.0 * PI * PI * max(sin(uv.y * PI), 1e-5));
}

// ── What a ray hits ────────────────────────────────────────────────────────

struct Corners { uint3 i; float3 w; };

Corners cornersOf(Part p, uint triangleAt, float2 bary) {
  Corners c;
  c.w = float3(1.0 - bary.x - bary.y, bary);
  if (p.indexAt == NONE) c.i = triangleAt * 3u + uint3(0, 1, 2);
  else c.i = geometries[NonUniformResourceIndex(p.geometry)].Load3(p.indexAt + triangleAt * 12u);
  return c;
}
float3 read3(uint g, uint at, uint i) { return asfloat(geometries[NonUniformResourceIndex(g)].Load3(at + i * 12u)); }
float3 blend3(uint g, uint at, Corners c) { return read3(g, at, c.i.x) * c.w.x + read3(g, at, c.i.y) * c.w.y + read3(g, at, c.i.z) * c.w.z; }
float2 uvOf(Part p, Corners c) {
  if (p.uvAt == NONE) return 0.0;
  ByteAddressBuffer b = geometries[NonUniformResourceIndex(p.geometry)];
  return asfloat(b.Load2(p.uvAt + c.i.x * 8u)) * c.w.x + asfloat(b.Load2(p.uvAt + c.i.y * 8u)) * c.w.y + asfloat(b.Load2(p.uvAt + c.i.z * 8u)) * c.w.z;
}
float4 blend4(uint g, uint at, Corners c) {
  ByteAddressBuffer b = geometries[NonUniformResourceIndex(g)];
  return asfloat(b.Load4(at + c.i.x * 16u)) * c.w.x + asfloat(b.Load4(at + c.i.y * 16u)) * c.w.y + asfloat(b.Load4(at + c.i.z * 16u)) * c.w.z;
}
float4 picture(int which, uint m, uint row, float2 uv) {
  float3 at = float3(uv, 1.0);
  return pictures[NonUniformResourceIndex(which)].SampleLevel(tiled, float2(dot(materials[m].layout[row].xyz, at), dot(materials[m].layout[row + 1u].xyz, at)), 0.0);
}

// A copy's own colour: ten bits each of red, green and blue as square roots, and a bit that says there is one.
float3 tintOf(uint t) {
  if (t == 0u) return 1.0;
  float3 c = float3(t & 1023u, (t >> 10u) & 1023u, (t >> 20u) & 1023u) / 1023.0;
  return c * c;
}

// Whether chance decided if something was there.
static bool byChance = false;
// Whether a see-through material is there at a point, in this sample.
bool there(uint partAt, uint triangleAt, float2 bary, bool sure) {
  Part p = parts[partAt];
  float a = materials[p.material].opacity, test = materials[p.material].alphaTest;
  int map = materials[p.material].map, alpha = materials[p.material].alphaMap;
  bool painted = (materials[p.material].flags & PAINTED) && p.colorAt != NONE;
  if (map >= 0 || alpha >= 0 || painted) {
    Corners c = cornersOf(p, triangleAt, bary);
    float2 uv = uvOf(p, c);
    if (map >= 0) a *= picture(map, p.material, 0u, uv).a;
    if (alpha >= 0) a *= picture(alpha, p.material, 10u, uv).r;
    if (painted) a *= blend4(p.geometry, p.colorAt, c).a;
  }
  if (test != 0.0) return a >= test;
  if (sure) return a >= 0.1;
  if (a >= 1.0) return true;
  byChance = true;
  // One number per triangle and sample: a triangle that is asked about twice answers the same.
  return a >= unit(hash(mixSeed(mixSeed(pixelSeed ^ hash(sampleIndex), dimension), partAt * 0x01000193u + triangleAt)));
}

struct Hit { float dist; uint part, triangleAt; float2 bary; float side; float3x3 back; float3x3 forth; };

bool closest(float3 from, float3 dir, uint mask, float reach, bool sure, out Hit h) {
  RayQuery<RAY_FLAG_CULL_BACK_FACING_TRIANGLES | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
  RayDesc r; r.Origin = from; r.Direction = dir; r.TMin = 0.0; r.TMax = reach;
  q.TraceRayInline(scene, RAY_FLAG_NONE, mask, r);
  while (q.Proceed()) if (there(q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics(), sure)) q.CommitNonOpaqueTriangleHit();
  dimension++;
  h = (Hit)0;
  if (q.CommittedStatus() != COMMITTED_TRIANGLE_HIT) return false;
  h.dist = q.CommittedRayT(); h.part = q.CommittedInstanceID(); h.triangleAt = q.CommittedPrimitiveIndex(); h.bary = q.CommittedTriangleBarycentrics();
  h.side = q.CommittedTriangleFrontFace() ? 1.0 : -1.0;
  h.back = (float3x3)q.CommittedWorldToObject3x4(); h.forth = (float3x3)q.CommittedObjectToWorld3x4();
  return true;
}

float3 faceNormalOf(Part p, Corners c, Hit h, float3 dir) {
  float3 a = read3(p.geometry, p.positionAt, c.i.x), b = read3(p.geometry, p.positionAt, c.i.y), d = read3(p.geometry, p.positionAt, c.i.z);
  float3 n = normalize(mul(cross(b - a, d - a), h.back));
  return dot(n, dir) > 0.0 ? -n : n;
}

bool internal(float c, float eta) { return eta * sqrt(saturate(1.0 - c * c)) > 1.0; }
float schlick(float c, float f0) { return f0 + (1.0 - f0) * pow5(saturate(1.0 - c)); }

// How much light comes straight through: nothing past a solid thing, tinted by glass, thinned by what is under a skin.
float3 through(float3 from, float3 dir, float reach) {
  {
    RayQuery<RAY_FLAG_CULL_BACK_FACING_TRIANGLES | RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
    RayDesc r; r.Origin = from; r.Direction = dir; r.TMin = 0.0; r.TMax = reach;
    q.TraceRayInline(scene, RAY_FLAG_NONE, SOLID, r);
    while (q.Proceed()) if (there(q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics(), false)) q.CommitNonOpaqueTriangleHit();
    dimension++;
    if (q.CommittedStatus() == COMMITTED_TRIANGLE_HIT) return 0.0;
  }
  float3 tint = 1.0;
  bool within = true; // until it has gone in somewhere, a way out starts inside, and its angle is the one inside
  for (int i = 0; i < 12; i++) {
    Hit h;
    if (!closest(from, dir, GLASS, reach, false, h)) return tint;
    Part p = parts[h.part];
    Corners co = cornersOf(p, h.triangleAt, h.bary);
    uint m = p.material;
    uint flags = materials[m].flags;
    float3 n = normalize(mul(blend3(p.geometry, p.normalAt, co), h.back)), face = faceNormalOf(p, co, h, dir);
    // What the glass turns back on the way in and on the way out is not seen past it.
    float c = abs(dot(n, dir)), e = 1.0 / materials[m].ior, f0 = sq((1.0 - e) / (1.0 + e));
    if (h.side <= 0.0 && !(flags & THIN)) {
      if (!within) c = sqrt(saturate(1.0 - e * e * (1.0 - c * c)));
      else if (internal(c, materials[m].ior)) return 0.0;
    }
    within = false;
    tint *= 1.0 - schlick(c, f0);
    float metal = materials[m].metalness;
    if (materials[m].metalMap >= 0) metal *= picture(materials[m].metalMap, m, 2u, uvOf(p, co)).b;
    float clear = materials[m].transmission * (1.0 - metal);
    if (h.side > 0.0) {
      float3 color = materials[m].color;
      if (materials[m].map >= 0) color *= picture(materials[m].map, m, 0u, uvOf(p, co)).rgb;
      if ((flags & PAINTED) && p.colorAt != NONE) color *= blend4(p.geometry, p.colorAt, co).rgb;
      color *= tintOf(p.tint);
      // The share of it that is glass lets light by; the rest is in the way.
      tint *= color * clear;
    } else {
      tint *= clear;
      if (materials[m].attenuationDistance > 0.0) tint *= pow(max(materials[m].attenuation, 1e-6), h.dist / materials[m].attenuationDistance);
#if SX_DEEP
      tint *= exp(-materials[m].density * h.dist);
#endif
    }
    if (!any(tint > 1e-5)) return 0.0;
    from = stepOff(from + dir * h.dist, -face);
    reach -= h.dist;
  }
  return 0.0;
}

// ── Surfaces ───────────────────────────────────────────────────────────────

struct Surface {
  float3 color, emissive, normal, coatNormal, faceNormal, f0Color, f90Color, sheenColor;
  float3x3 frame, coatFrame;         // rows: along, across, normal
  float2 rough;                      // along and across the grain, softened after blurry bounces
  float plainRough, metalness, transmission, coat, coatRough, eta, f0, sheen, sheenRough, film, filmIor, filmThickness;
  float3 along;                      // which way its threads or marks lie, for the denoiser
};

#if SX_CRAFT
#include "craft.hlsl"
#endif

#if SX_EDGE
// The surface's mean direction within the radius: a few short rays down each of three axes, and
// every hit counts by how likely the three together were to find it. Like the light a rounded edge catches.
float3 softNormal(float3 p, float3 n, float radius, uint own) {
  float3x3 frame = basisOf(n);
  float4 q = float4(rand2(), rand2());
  float3 sum = n * 1e-3;
  for (int k = 0; k < 4; k++) {
    float4 s = frac(q + float(k) * float4(0.6180340, 0.7548777, 0.5698403, 0.4655712));
    float3 axis = s.x < 0.5 ? frame[2] : (s.x < 0.75 ? frame[0] : frame[1]);
    float3 u = s.x < 0.5 ? frame[0] : (s.x < 0.75 ? frame[1] : frame[2]), v = cross(axis, u);
    if (s.w < 0.5) axis = -axis;
    if (s.x < 0.5) axis = n; // from the outside in, along the normal; both ways along the surface
    float r = radius * sqrt(s.y), h = sqrt(max(0.0, radius * radius - r * r)), turn = 2.0 * PI * s.z;
    if (h <= 0.0) continue;
    RayQuery<RAY_FLAG_FORCE_OPAQUE | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> ray;
    RayDesc d; d.Origin = p + (u * cos(turn) + v * sin(turn)) * r + axis * h; d.Direction = -axis; d.TMin = 0.0; d.TMax = 2.0 * h;
    ray.TraceRayInline(scene, RAY_FLAG_NONE, SOLID | GLASS, d);
    ray.Proceed();
    if (ray.CommittedStatus() != COMMITTED_TRIANGLE_HIT || !ray.CommittedTriangleFrontFace()) continue;
    if (parts[ray.CommittedInstanceID()].material != own) continue;
    Part part = parts[ray.CommittedInstanceID()];
    Corners c = cornersOf(part, ray.CommittedPrimitiveIndex(), ray.CommittedTriangleBarycentrics());
    float3 found = normalize(mul(blend3(part.geometry, part.normalAt, c), (float3x3)ray.CommittedWorldToObject3x4()));
    float3 share = abs(mul(frame, found));
    sum += found / max(0.05, 0.25 * share.x + 0.25 * share.y + 0.5 * share.z);
  }
  return normalize(sum);
}
// Turns the point's shading from one direction to another, relief and grain included.
void turnTo(float3 a, float3 b, float3 wo, inout Surface s) {
  float d = dot(b, wo);
  if (d < 0.02) b = normalize(b + wo * (0.02 - d)); // never away from the viewer, which would show as a black line
  float c = dot(a, b);
  if (c > 0.999999 || c < -0.9) return;
  float3 v = cross(a, b);
  float k = 1.0 / (1.0 + c);
#define TURNED(x) ((x) * c + cross(v, x) + v * (dot(v, x) * k))
  s.normal = normalize(TURNED(s.normal)); s.coatNormal = normalize(TURNED(s.coatNormal));
  s.frame = float3x3(TURNED(s.frame[0]), TURNED(s.frame[1]), s.normal);
  s.coatFrame = float3x3(TURNED(s.coatFrame[0]), TURNED(s.coatFrame[1]), s.coatNormal);
}
#endif

// Everything the light needs to know about a point. `blurred`: how rough the bounces before were, which blurs what follows.
Surface surfaceAt(Hit h, float3 p, float3 dir, float blurred) {
  Part part = parts[h.part];
  uint m = part.material;
  Corners c = cornersOf(part, h.triangleAt, h.bary);
  uint flags = materials[m].flags;
  float2 uv = (flags & LAID) ? uvOf(part, c) : 0.0;
  Surface s = (Surface)0;
  s.faceNormal = faceNormalOf(part, c, h, dir);
  float3 smooth = (flags & FLAT) ? s.faceNormal * h.side : normalize(mul(blend3(part.geometry, part.normalAt, c), h.back));
  if (any(isnan(smooth))) smooth = s.faceNormal * h.side;

  float3 color = materials[m].color;
  if (materials[m].map >= 0) color *= picture(materials[m].map, m, 0u, uv).rgb;
  if ((flags & PAINTED) && part.colorAt != NONE) color *= blend4(part.geometry, part.colorAt, c).rgb;
  color *= tintOf(part.tint);
  float metal = materials[m].metalness, rough = materials[m].roughness;
  if (materials[m].metalMap >= 0) metal *= picture(materials[m].metalMap, m, 2u, uv).b;
  if (materials[m].roughMap >= 0) rough *= picture(materials[m].roughMap, m, 4u, uv).g;
  s.emissive = materials[m].emissive;
  if (materials[m].emissiveMap >= 0) s.emissive *= picture(materials[m].emissiveMap, m, 8u, uv).rgb;
  s.coat = materials[m].coat;
  if (materials[m].coatMap >= 0) s.coat *= picture(materials[m].coatMap, m, 12u, uv).r;

  float3 normal = smooth, coatNormal = smooth, tangent = 0.0;
  float hand = 1.0;
  if ((flags & LAID) && part.tangentAt != NONE) {
    float4 t = blend4(part.geometry, part.tangentAt, c);
    if (dot(t.xyz, t.xyz) > 0.0) { tangent = normalize(mul(h.forth, t.xyz)); hand = t.w < 0.0 ? -1.0 : 1.0; }
  }
  bool laid = dot(tangent, tangent) > 0.0;
  float3 across = laid ? cross(smooth, tangent) * hand : 0.0;
  if (dot(across, across) > 0.0) across = normalize(across);
  if (materials[m].normalMap >= 0 && laid) {
    float3 t = picture(materials[m].normalMap, m, 6u, uv).xyz * 2.0 - 1.0;
    t.xy *= materials[m].normalScale;
    normal = tangent * t.x + across * t.y + smooth * t.z;
    normal = dot(normal, normal) > 0.0 ? normalize(normal) : smooth;
  }
  float3 along = 0.0;
  if (materials[m].grain > 0.0 && laid) along = tangent * cos(materials[m].grainTurn) + across * sin(materials[m].grainTurn);
#if SX_CRAFT
  if (flags & CRAFTED) {
    float3x3 axes = float3x3(materials[m].axisX, materials[m].axisY, cross(materials[m].axisX, materials[m].axisY));
    float3 at = mul(axes, p - materials[m].centre), n = mul(axes, smooth);
    float3 U = laid ? tangent : axes[0], V = cross(smooth, U) * hand, goes = 0.0, tilt;
    sxCraft(at, n, uv, mul(axes, U), mul(axes, V), materials[m].c0, materials[m].c1, materials[m].c2, materials[m].c3, materials[m].c4, 0.0, color, metal, rough, goes, tilt);
    normal = normalize(normal + mul(tilt, axes));
    if (dot(goes, goes) > 0.0) { s.along = mul(goes, axes); if (materials[m].grain > 0.0) along = s.along; }
    if (materials[m].c0.x > 5.5) {
      // Lacquer over cloth never dries dead flat: reflections in it ripple a little.
      float wide = materials[m].c0.z;
      float3 wave = sxNoise(at / (wide * 2.6) + 11.0).xyz * 0.0018 + sxNoise(at / (wide * 0.8) + 5.0).xyz * 0.0005;
      coatNormal = normalize(coatNormal + mul(wave, axes));
    }
  }
#endif
  s.normal = normal * h.side; s.coatNormal = coatNormal * h.side;
  s.color = color; s.metalness = metal; s.transmission = materials[m].transmission;
  bool front = h.side > 0.0 || s.transmission == 0.0;
  s.eta = front || (flags & THIN) ? 1.0 / materials[m].ior : materials[m].ior;
  s.f0 = sq((1.0 - s.eta) / (1.0 + s.eta));
  s.f0Color = lerp(s.f0 * materials[m].specularColor * materials[m].specular, color, metal);
  s.f90Color = lerp(materials[m].specular, 1.0, metal);
  s.sheen = materials[m].sheen; s.sheenColor = materials[m].sheenColor; s.sheenRough = materials[m].sheenRoughness;
  s.film = materials[m].filmThickness > 0.0 ? materials[m].film : 0.0; s.filmIor = materials[m].filmIor; s.filmThickness = materials[m].filmThickness;

  // Glossy bounces after a rough one are blurred a little: far fewer bright speckles.
  float least = max(blurred * 2.5, 1e-3);
  s.plainRough = rough * rough;
  s.rough = clamp(s.plainRough, least, 1.0);
  s.coatRough = clamp(sq(materials[m].coatRoughness), least, 1.0);
  s.frame = basisOf(s.normal); s.coatFrame = basisOf(s.coatNormal);
  float grain = materials[m].grain;
  if (grain > 0.0) {
    float3 t = along - s.normal * dot(s.normal, along);
    if (dot(t, t) > 1e-8) {
      t = normalize(t);
      s.frame = float3x3(t, cross(s.normal, t), s.normal);
      s.rough.x = clamp(lerp(s.plainRough, 1.0, grain * grain), least, 1.0); // wider along the grain, as three.js has it
    }
  }
#if SX_EDGE
  if (materials[m].edge > 0.0 && h.side > 0.0 && blurred < 0.35) turnTo(s.coatNormal, softNormal(p, s.coatNormal, materials[m].edge, m), -dir, s);
#endif
  return s;
}

// ── How light turns at a surface ───────────────────────────────────────────

float lambda(float3 w, float2 a) { return (-1.0 + sqrt(1.0 + (sq(a.x * w.x) + sq(a.y * w.y)) / max(w.z * w.z, 1e-7))) * 0.5; }
float ggxD(float3 h, float2 a) { float d = sq(h.x / a.x) + sq(h.y / a.y) + h.z * h.z; return 1.0 / (PI * a.x * a.y * d * d); }
float3 ggxHalf(float3 wo, float2 a, float2 u) { // Dupuy and Benyoub 2023
  float3 v = normalize(float3(a * wo.xy, wo.z));
  float phi = 2.0 * PI * u.x, z = (1.0 - u.y) * (1.0 + v.z) - v.z, s = sqrt(saturate(1.0 - z * z));
  float3 h = float3(s * cos(phi), s * sin(phi), z) + v;
  return normalize(float3(a * h.xy, max(1e-6, h.z)));
}
float dielectric(float c, float eta) {
  float s2 = eta * eta * (1.0 - c * c);
  if (s2 >= 1.0) return 1.0;
  float t = sqrt(max(0.0, 1.0 - s2)), a = (c - eta * t) / (c + eta * t), b = (eta * c - t) / (eta * c + t);
  return (a * a + b * b) * 0.5;
}
float disney(float c, Surface s) { return internal(c, s.eta) ? 1.0 : lerp(dielectric(abs(c), s.eta), schlick(c, s.f0), s.metalness); }

// Cloth's soft rim (Conty and Kulla 2017).
float velvetL(float x, float a) {
  float k = sq(1.0 - a);
  return lerp(21.5473, 25.3245, k) / (1.0 + lerp(3.82987, 3.32435, k) * pow(abs(x), lerp(0.19823, 0.16801, k))) + lerp(-1.97760, -1.27393, k) * x + lerp(-4.32054, -4.85967, k);
}
float velvetLambda(float c, float a) { return abs(c) < 0.5 ? exp(velvetL(c, a)) : exp(2.0 * velvetL(0.5, a) - velvetL(1.0 - c, a)); }
float velvet(float o, float i, float h, float rough) {
  float a = sq(max(rough, 0.07)), inv = 1.0 / a;
  float D = (2.0 + inv) * pow(max(1.0 - h * h, 0.001), 0.5 * inv) / (2.0 * PI);
  return D / ((1.0 + velvetLambda(o, a) + velvetLambda(i, a)) * 4.0 * max(o * i, 1e-4));
}
float velvetTakes(float c, float rough) { float a = sq(max(rough, 0.07)), x = 1.0 - saturate(c); return 0.65584461 * x * x * x + 1.0 / (4.16526551 + exp(-7.97291361 * sqrt(a) + 6.33516894)); }

// The colours of a thin film, as on soap and heated steel (Belcour and Barla 2017).
float3 filmWaves(float opd, float3 shift) {
  float phase = 2.0 * PI * opd * 1e-9;
  const float3 val = float3(5.4856e-13, 4.4201e-13, 5.2481e-13), pos = float3(1.6810e+06, 1.7953e+06, 2.2084e+06), wide = float3(4.3278e+09, 9.3046e+09, 6.6121e+09);
  float3 xyz = val * sqrt(2.0 * PI * wide) * cos(pos * phase + shift) * exp(-sq(phase) * wide);
  xyz.x += 9.7470e-14 * sqrt(2.0 * PI * 4.5282e+09) * cos(2.2399e+06 * phase + shift.x) * exp(-4.5282e+09 * sq(phase));
  xyz /= 1.0685e-7;
  return float3(dot(xyz, float3(3.2404542, -1.5371385, -0.4985314)), dot(xyz, float3(-0.9692660, 1.8760108, 0.0415560)), dot(xyz, float3(0.0556434, -0.2040259, 1.0572252)));
}
float3 filmColor(float ior, float c1, float thick, float3 base) {
  ior = lerp(1.0, ior, smoothstep(0.0, 0.03, thick));
  float c2 = 1.0 - sq(1.0 / ior) * (1.0 - c1 * c1);
  if (c2 < 0.0) return 1.0;
  c2 = sqrt(c2);
  float R12 = schlick(c1, sq((ior - 1.0) / (ior + 1.0))), T = 1.0 - R12;
  float3 r0 = sqrt(clamp(base, 0.0, 0.9999)), under = (1.0 + r0) / (1.0 - r0);
  float3 R1 = sq((under - ior) / (under + ior)), R23 = R1 + (1.0 - R1) * pow5(saturate(1.0 - c2));
  float3 phi = PI + float3(under.x < ior ? PI : 0.0, under.y < ior ? PI : 0.0, under.z < ior ? PI : 0.0);
  float opd = 2.0 * ior * thick * c2;
  float3 R123 = clamp(R12 * R23, 1e-5, 0.9999), r = sqrt(R123), Rs = sq(T) * R23 / (1.0 - R123), sum = R12 + Rs, Cm = Rs - T;
  for (int m = 1; m <= 2; m++) { Cm *= r; sum += Cm * 2.0 * filmWaves(m * opd, m * phi); }
  return max(sum, 0.0);
}

float4 lobes(float z, float coatZ, Surface s) { // chances of: diffuse, glossy, through, coat
  float f = disney(z, s), through = lerp(max(0.25, f), 1.0, s.metalness), solid = 0.5 + 0.5 * s.metalness;
  float4 w = float4((1.0 - s.transmission) * (1.0 - solid), s.transmission * through + (1.0 - s.transmission) * solid, s.transmission * (1.0 - through), s.coat * schlick(coatZ, 0.04));
  return w / dot(w, 1.0);
}

// The light that turns from `to` toward the viewer, times the cosine, and the chance of sampling it. Both in the world.
float shade(float3 view, float3 to, Surface s, float4 w, out float3 color) {
  float pdf = 0.0; color = 0.0;
  float3 wo = mul(s.frame, view), wi = mul(s.frame, to);
  if (wi.z > 0.0) {
    float3 h = normalize(wo + wi);
    float hv = dot(wo, h);
    if (w.x > 0.0) {
      float fl = pow5(1.0 - saturate(wi.z)), fv = pow5(1.0 - saturate(wo.z)), rr = 0.5 + 2.0 * s.plainRough * fl * fl;
      float retro = rr * (fl + fv + fl * fv * (rr - 1.0)), lambert = (1.0 - 0.5 * fl) * (1.0 - 0.5 * fv);
      color = (internal(wo.z, s.eta) ? 0.0 : 1.0 - disney(hv, s)) * (1.0 - s.transmission) * (1.0 - s.metalness) * wi.z * s.color * (retro + lambert) / PI;
      pdf += w.x * wi.z / PI;
    }
    if (w.y > 0.0) {
      float3 F = internal(wo.z, s.eta) ? s.f90Color : s.f0Color + (s.f90Color - s.f0Color) * pow5(saturate(1.0 - hv));
      if (s.film > 0.0) F = lerp(F, filmColor(s.filmIor, hv, s.filmThickness, s.f0Color), s.film);
      float D = ggxD(h, s.rough), lo = lambda(wo, s.rough), li = lambda(wi, s.rough), z = max(abs(wo.z), 1e-6);
      color += F * D / (4.0 * z * (1.0 + lo + li));
      pdf += D / ((1.0 + lo) * 4.0 * z) * w.y;
    }
    if (s.sheen > 0.0) {
      float most = max(s.sheenColor.r, max(s.sheenColor.g, s.sheenColor.b));
      color *= lerp(1.0, min(1.0 - most * velvetTakes(wo.z, s.sheenRough), 1.0 - most * velvetTakes(wi.z, s.sheenRough)), s.sheen);
      color += s.sheenColor * velvet(max(wo.z, 1e-3), wi.z, h.z, s.sheenRough) * wi.z * s.sheen;
    }
  } else if (w.z > 0.0 && !internal(min(wo.z, 1.0), s.eta)) {
    color = s.transmission * s.color; pdf = w.z / (1.0 - schlick(wo.z, s.f0));
  }
  if (w.w > 0.0) {
    float3 co = mul(s.coatFrame, view), ci = mul(s.coatFrame, to);
    if (ci.z > 0.0) {
      float3 h = normalize(co + ci);
      float a = s.coatRough, D = ggxD(h, a), lo = lambda(co, a), li = lambda(ci, a), F = schlick(dot(co, h), 0.04), z = max(abs(co.z), 1e-6);
      color = color * (1.0 - s.coat * F) + s.coat * F * D / (4.0 * z * (1.0 + lo + li));
      pdf += D / ((1.0 + lo) * 4.0 * z) * w.w;
    }
  }
  return pdf;
}

// For checking (never shipped): SX_BLIND 1 counts only lights that were aimed at, 2 only lights a bounce ran into.
// Both and the mix of them must come to the same picture.
#ifndef SX_BLIND
#define SX_BLIND 0
#endif
float aimed(float chance, float pdf) { return SX_BLIND == 1 ? 1.0 : (SX_BLIND == 2 ? 0.0 : power2(chance, pdf)); }
float met(float pdf, float chance) { return SX_BLIND == 1 ? 0.0 : (SX_BLIND == 2 ? 1.0 : power2(pdf, chance)); }

// ── Lights ─────────────────────────────────────────────────────────────────

float share() { return 1.0 / max(1.0, float(lights) + (envIntensity > 0.0 ? 1.0 : 0.0)); }

// Panels and discs a bounce runs into. The other kinds are too small to be hit.
float3 lightsHit(float3 from, float3 dir, float reach, float pdf) {
  float3 sum = 0.0;
  for (uint i = 0; i < lights; i++) {
    Light l = lightList[i];
    if (l.kind > 1u) continue;
    float3 n = normalize(cross(l.u, l.v));
    float c = dot(n, dir);
    if (c <= 0.0) continue;
    float t = dot(l.position - from, n) / c;
    if (t <= 0.0 || t >= reach) continue;
    float3 p = from + dir * t - l.position;
    float2 at = float2(dot(p, l.u) / dot(l.u, l.u), dot(p, l.v) / dot(l.v, l.v));
    if (l.kind == 1u ? dot(at, at) > 0.25 : any(abs(at) > 0.5)) continue;
    sum += l.emission * met(pdf, t * t / (l.area * c) * share());
  }
  return sum;
}

float fallOff(Light l, float d) {
  float f = 1.0 / max(pow(max(d, 1e-6), l.decay), l.kind == 4u ? 0.01 : 1e-7);
  if (l.distance > 0.0) f *= sq(saturate(1.0 - sq(sq(d / l.distance))));
  return f;
}

// One light, or a bright spot of the surroundings, as seen from a point: which way, how far, how bright, and the
// chance of picking it. `alone`: nothing else finds it, so it counts in full.
float pickLight(float3 at, out float3 to, out float reach, out float3 glow, out bool alone) {
  to = 0.0; glow = 0.0; reach = FAR; alone = false;
  uint n = lights + (envIntensity > 0.0 ? 1u : 0u);
  float which = rand1();
  float2 q = rand2();
  if (!n) return 0.0;
  uint l0 = min(uint(which * n), n - 1u);
  float chance = 0.0;
  if (l0 < lights) {
    Light l = lightList[l0];
    glow = l.emission;
    if (l.kind == 3u) { to = l.u; alone = true; return share(); }
    float3 spot = l.position, normal = normalize(cross(l.u, l.v));
    if (l.kind == 0u) spot += l.u * (q.x - 0.5) + l.v * (q.y - 0.5);
    else if (l.kind == 1u) { float2 d = disc(q) * 0.5; spot += l.u * d.x + l.v * d.y; }
    else if (l.kind == 2u) { float2 d = disc(q) * l.radius; spot += l.u * d.x + l.v * d.y - normal * (l.radius * l.coneCos / max(sqrt(saturate(1.0 - l.coneCos * l.coneCos)), 1e-7)); }
    else { float2 d = disc(q) * l.radius; float3x3 f = basisOf(normalize(l.position - at + 1e-6)); spot += f[0] * d.x + f[1] * d.y; } // a bulb is round from everywhere
    float3 way = spot - at;
    reach = length(way); to = way / max(reach, 1e-7);
    float c = dot(to, normal);
    if (l.kind < 2u) { if (c > 0.0) chance = reach * reach / (l.area * c); }
    else { alone = true; chance = 1.0; glow *= fallOff(l, reach); if (l.kind == 2u) glow *= smoothstep(l.coneCos, l.penumbraCos, c); }
  } else {
    uint t = min(uint(q.x * envTexels), envTexels - 1u);
    Alias a = aliases[t];
    if (q.y > a.keep) t = a.other; // a number of its own: what is left of q.x after so many texels is too coarse
    float2 uv = (float2(t % envSize.x, t / envSize.x) + rand2()) / envSize;
    float phi = (uv.x - 0.5) * 2.0 * PI, theta = (1.0 - uv.y) * PI;
    chance = envPdf(uv); glow = envIntensity * envAt(uv);
    to = mul(float3(sin(theta) * cos(phi), cos(theta), sin(theta) * sin(phi)), toPicture());
    if (room.w > 0.0) {
      float3 way = to - stand(at); float away = length(way); way /= away;
      chance *= away * away / max(1e-4, dot(to, way));
      to = way;
    }
  }
  return chance * share();
}

// ── What the denoiser is told ──────────────────────────────────────────────

// The colour and direction of the first thing one looks at, not through: clear glass is walked through, bent as light is.
void note(uint slot, uint2 at, Surface s, uint m) {
  float3 color = s.color;
#if SX_DEEP
  if (materials[m].density > 0.0) color = materials[m].look;
#endif
  // Which way threads lie shows in the colour: on carbon that is most of what the eye sees.
  if (materials[m].flags & CRAFTED) color = sqrt(saturate(color)) * (dot(s.along, s.along) > 0.0 ? 0.62 + 0.38 * abs(dot(s.along, normalize(cameraWorld._m00_m10_m20))) : 1.0);
  guides[slot * 2u] += float4(color, 1.0);
  guides[slot * 2u + 1u] += float4(s.normal * 0.5 + 0.5, 1.0);
}
bool isClear(uint m) { return materials[m].transmission > 0.5 && materials[m].roughness < 0.2 && materials[m].density == 0.0; }

void lookThrough(uint slot, uint2 at, float3 from, float3 dir) {
  for (int i = 0; i < 12; i++) {
    Hit h;
    if (!closest(from, dir, SOLID | GLASS, FAR, true, h)) return;
    float3 p = from + dir * h.dist;
    uint m = parts[h.part].material;
    Surface s = surfaceAt(h, p, dir, 1.0);
    if (!isClear(m) || i == 11) { note(slot, at, s, m); return; }
    float3 bent = materials[m].flags & THIN ? dir : refract(dir, s.normal, s.eta);
    bool back = dot(bent, bent) < 0.5;
    if (back) bent = reflect(dir, s.normal);
    from = stepOff(p, back ? s.faceNormal : -s.faceNormal);
    dir = normalize(bent);
  }
}

// ── One path ───────────────────────────────────────────────────────────────

float tent(float x) { return x < 0.5 ? sqrt(2.0 * x) - 1.0 : 1.0 - sqrt(2.0 - 2.0 * x); }

[RootSignature(ROOT)]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID) {
  uint2 px = id.xy + corner;
  if (any(px >= size) || any(float2(px) + 1.0 <= rect.xy) || any(float2(px) >= rect.xy + rect.zw)) return;
  uint slot = px.y * size.x + px.x;
  pixelSeed = mixSeed(hash(slot + 1u), seedBase); dimension = 0u;

  float2 j = rand2();
  float2 ndc = 2.0 * (float2(px) - rect.xy + 0.5 + float2(tent(j.x), tent(j.y))) / rect.zw - 1.0; // rows from the bottom up, as WebGL has them
  float4 o = mul(cameraWorld, mul(cameraInverse, float4(ndc, -1.0, 1.0)));
  float3 from = o.xyz / o.w, dir = normalize(mul((float3x3)cameraWorld, mul(cameraInverse, float4(ndc, 0.0, 1.0)).xyz));
  if (lens > 0.0) {
    // Sharp on a plane, not on a ball round the lens.
    float3 ahead = -normalize(cameraWorld._m02_m12_m22), focal = from + dir * focus / max(1e-3, dot(dir, ahead));
    float2 d = disc(rand2()) * lens;
    from += mul((float3x3)cameraWorld, float3(d, 0.0));
    dir = normalize(focal - from);
  }

  float3 light = 0.0, carry = 1.0;
  float cover = 0.0, blurred = 0.0, lastPdf = 0.0;
  bool straight = true, first = true;
  int spare = 10;
  uint depth = 0u;
#if SX_DEEP
  uint inside = NONE; // the material whose fog the ray is in
  int walk = 256;     // steps in a fog, and turns on its skin from inside, have their own budget: its deep colours come from long walks
  const uint most = 320u;
#else
  const uint most = 40u;
#endif
  for (int i = 0; i < int(bounces) && depth < most; i++) {
    depth++;
    Hit h;
    bool hit = closest(from, dir, SOLID | GLASS, FAR, false, h);
    // A half-clear thing is there for some samples only, but what the denoiser is told must not be a matter of chance.
    bool told = false;
    if (first && byChance && sampleIndex < guideSamples) { uint keep = dimension; lookThrough(slot, px, from, dir); dimension = keep; told = true; }
#if SX_DEEP
    if (inside != NONE && hit) {
      float far = -log(max(1.0 - rand1(), 1e-9)) / materials[inside].density;
      if (far < h.dist) {
        // It meets a grain of the fog, and goes on in any direction.
        float3 p = from + dir * far;
        first = false; straight = false; cover = 1.0; blurred += 0.2;
        carry *= materials[inside].scatter;
        float3 to, glow; float reach; bool alone;
        float chance = pickLight(p, to, reach, glow, alone);
        if (chance > 0.0) light += carry * glow / (4.0 * PI) * through(p, to, reach) * (alone ? 1.0 : aimed(chance, 1.0 / (4.0 * PI))) / chance;
        float stay = min(1.0, max(carry.r, max(carry.g, carry.b)) * 4.0);
        if (rand1() > stay) break;
        carry /= stay;
        lastPdf = 1.0 / (4.0 * PI);
        from = p; dir = ball(rand2());
        if (walk > 0) { walk--; i--; }
        continue;
      }
    }
#endif
    if (!first && !straight) light += carry * lightsHit(from, dir, hit ? h.dist : FAR, lastPdf);
    if (!hit) {
      if (straight) {
        // Nothing but clear things in the way: what they took out of the ray covers what is behind like a film.
        // One ray may carry more than one ray's worth; only their mean stays below it.
        float least = min(carry.r, min(carry.g, carry.b));
        light += carry - least; cover = 1.0 - least;
      } else {
        if (envIntensity > 0.0) {
          float ratio; float2 uv = dirToUv(mul(toPicture(), toRoom(from, dir, ratio)));
          light += carry * envIntensity * envAt(uv) * met(lastPdf, envPdf(uv) * ratio * share());
        }
        cover = 1.0;
      }
      break;
    }
    uint m = parts[h.part].material, flags = materials[m].flags;
    if (first && (flags & MATTE)) break;
    float3 p = from + dir * h.dist;
#if SX_DEEP
    Surface s = surfaceAt(h, p, dir, inside != NONE ? 0.0 : blurred); // the light in a fog is soft as it is
#else
    Surface s = surfaceAt(h, p, dir, blurred);
#endif
    if (first && !told && sampleIndex < guideSamples) {
      if (isClear(m)) { uint keep = dimension; lookThrough(slot, px, from, dir); dimension = keep; }
      else note(slot, px, s, m);
    }
    first = false; cover = 1.0;
    bool front = h.side > 0.0 || s.transmission == 0.0;

    float3 view = -dir, wo = mul(s.frame, view), co = mul(s.coatFrame, view);
    float4 w = lobes(wo.z, co.z, s);

    // Which way on.
    float pick = rand1(); float2 u = rand2(); float3 next;
    bool kept = false; // it met rough glass so slantwise that it cannot leave: it turns back
    bool whole = false, lost = false; // a gloss that points into the thing: a neighbouring dent stands in the way
    if (pick <= w.x) next = mul(float3(disc(u), sqrt(1.0 - u.x)), s.frame);
    else if (pick <= w.x + w.y) { next = -reflect(wo, ggxHalf(wo, s.rough, u)); lost = next.z <= 0.0;
      // Nothing gets out at this angle, so what the dents throw back at the skin must stay inside as well.
      if (lost && internal(wo.z, s.eta)) { lost = false; whole = true; next.z = max(-next.z, 1e-4); }
      next = mul(next, s.frame); }
    else if (pick <= w.x + w.y + w.z) {
      float3 grain = normalize(float3(0, 0, 1) + ball(u) * s.plainRough), bent = refract(-wo, grain, s.eta);
      kept = dot(bent, bent) < 0.5;
      if (kept) { bent = reflect(-wo, grain); bent.z = max(abs(bent.z), 1e-4); }
      else if (flags & THIN) {
        bent = -refract(-normalize(bent), float3(0, 0, -1), 1.0 / s.eta);
        if (dot(bent, bent) < 0.5) bent = -wo;
      }
      kept = kept || bent.z > 0.0;
      next = mul(normalize(bent), s.frame);
    } else { next = mul(-reflect(co, ggxHalf(co, s.coatRough, u)), s.coatFrame); lost = dot(next, s.normal) <= 0.0; }
    next = normalize(next);
    float3 color;
    float pdf = shade(view, next, s, w, color);
    if (kept) { color = s.transmission * s.color * (1.0 - schlick(wo.z, s.f0)) / w.z * 1e15; pdf = 1e15; } // nothing else finds this way
    if (whole) { color = s.f90Color / w.y * 1e15; pdf = 1e15; }
    if (lost) pdf = 0.0;
    bool below = dot(next, s.faceNormal) < 0.0;

    // Straight to a light, from the side it is seen from, wherever the bounce goes.
    {
      float3 above = stepOff(p, s.faceNormal), to, glow; float reach; bool alone;
      float chance = pickLight(above, to, reach, glow, alone);
      if (chance > 0.0 && dot(s.faceNormal, to) > 0.0 && dot(s.normal, to) > 0.0) {
        float3 c2; float p2 = shade(view, to, s, w, c2);
        float3 worth = carry * glow * c2;
        if (p2 > 0.0 && any(worth > 0.0)) light += worth * through(above, to, reach) * (alone ? 1.0 : aimed(chance, p2)) / chance;
      }
    }

    if (!below) { blurred += sqrt(saturate(1.0 - sq(dot(normalize(next + view), s.normal)))); straight = false; }
    light += s.emissive * carry;
    if (!(pdf > 0.0) || (dot(next, s.normal) > 0.0) != (dot(next, s.faceNormal) > 0.0)) break;
    // Turns inside glass are free, up to a point.
#if SX_DEEP
    if (inside != NONE && !below && walk > 0) { walk--; i--; } else
#endif
    if ((bounces > 1u || s.transmission > 0.0) && (dot(next, s.faceNormal * h.side) < 0.0 || below) && spare > 0) { spare--; i--; }
    if (!front && materials[m].attenuationDistance > 0.0) carry *= pow(max(materials[m].attenuation, 1e-6), h.dist / materials[m].attenuationDistance);
    float3 turn = color / pdf;
    float stay = min(1.0, max(sqrt(lum(carry * turn) / max(lum(carry), 1e-12)), depth < 3u ? 1.0 : 0.0));
    if (rand1() > stay) break;
    carry *= turn * min(1.0 / stay, 20.0);
    if (any(isnan(carry)) || any(isinf(carry)) || !any(carry > 0.0)) break;
    // Through glass the ray goes on as it was: the last surface that turned it is the one that chose its way.
    if (!below) lastPdf = pdf;
#if SX_DEEP
    if (below) inside = h.side > 0.0 && materials[m].density > 0.0 ? m : NONE;
#endif
    from = stepOff(p, below ? -s.faceNormal : s.faceNormal); dir = next;
  }
  if (any(isnan(light)) || any(isinf(light))) light = 0.0;
  accum[slot] += float4(light, cover);
}
