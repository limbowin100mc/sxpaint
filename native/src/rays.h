// Ray work on Embree meshes: ambient occlusion over many points, and plain
// ray casts (for thickness, baking and picking). Spread over all CPU cores.
#pragma once
#include <cstddef>
#include <cstdint>

#include "embree.h"

/**
 * Cosine-weighted ambient occlusion at `n` points with normals: the share of
 * `rays` hemisphere rays (stratified, the same every run) that escape within
 * `distance`. Starts each ray `bias` off the surface.
 */
void occlusion(const Mesh& mesh, const float* points, const float* normals, size_t n, int rays, float distance, float bias, float* out);

/** `n` rays (origin xyz, direction xyz) â†’ distance (-1 for a miss), triangle, and unit geometric normal. */
void raycast(const Mesh& mesh, const float* rays, size_t n, float tnear, float tfar, float* t, int32_t* prim, float* normal);

/**
 * Wall thickness at `n` points with outward normals: the mean distance in
 * through the solid to its far side, over `rays` rays in a 30° cone around
 * the inward normal. A ray that finds no far side counts as `distance`.
 */
void thickness(const Mesh& mesh, const float* points, const float* normals, size_t n, int rays, float distance, float bias, float* out);
