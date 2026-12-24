#include "rays.h"
#include "threads.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <thread>
#include <vector>

template <class F>
void parallelFor(size_t n, F fn) {
  const size_t threads = (size_t)std::min(threadCount(), 64);
  if (n < 256 || threads == 1) {
    for (size_t i = 0; i < n; i++) fn(i);
    return;
  }
  std::atomic<size_t> next{0};
  const size_t chunk = 64;
  std::vector<std::thread> pool;
  for (size_t t = 0; t < threads; t++)
    pool.emplace_back([&] {
      for (;;) {
        size_t a = next.fetch_add(chunk);
        if (a >= n) return;
        size_t b = std::min(n, a + chunk);
        for (size_t i = a; i < b; i++) fn(i);
      }
    });
  for (auto& th : pool) th.join();
}

namespace {
inline uint32_t hash(uint32_t x) {
  x ^= x >> 16;
  x *= 0x7feb352d;
  x ^= x >> 15;
  x *= 0x846ca68b;
  x ^= x >> 16;
  return x;
}
inline float unit(uint32_t h) { return (h >> 8) * (1.0f / 16777216.0f); }

/** An orthonormal basis around n (Duff et al. 2017). */
inline void basis(const float n[3], float t[3], float b[3]) {
  const float s = std::copysign(1.0f, n[2]);
  const float a = -1.0f / (s + n[2]);
  const float c = n[0] * n[1] * a;
  t[0] = 1.0f + s * n[0] * n[0] * a;
  t[1] = s * c;
  t[2] = -s * n[0];
  b[0] = c;
  b[1] = s + n[1] * n[1] * a;
  b[2] = -n[1];
}
}  // namespace

void occlusion(const Mesh& mesh, const float* points, const float* normals, size_t n, int rays, float distance, float bias, float* out) {
  rays = std::max(1, rays);
  // A square grid of strata, so few rays still cover the hemisphere evenly.
  const int side = std::max(1, (int)std::lround(std::sqrt((double)rays)));
  const int total = side * side;
  parallelFor(n, [&](size_t i) {
    float nn[3] = {normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]};
    const float len = std::sqrt(nn[0] * nn[0] + nn[1] * nn[1] + nn[2] * nn[2]);
    if (len < 1e-8f) {
      out[i] = 1.0f;
      return;
    }
    nn[0] /= len;
    nn[1] /= len;
    nn[2] /= len;
    float t[3], b[3];
    basis(nn, t, b);
    const float o[3] = {points[i * 3] + nn[0] * bias, points[i * 3 + 1] + nn[1] * bias, points[i * 3 + 2] + nn[2] * bias};
    // Each point turns the strata by its own offset, so neighbours don't share a pattern.
    const uint32_t seed = hash((uint32_t)i * 9781u + 1u);
    const float ox = unit(seed), oy = unit(hash(seed));
    int open = 0;
    for (int k = 0; k < total; k++) {
      float u1 = ((k % side) + ox) / side, u2 = ((k / side) + oy) / side;
      if (u1 >= 1) u1 -= 1;
      if (u2 >= 1) u2 -= 1;
      // Cosine-weighted: a disc point lifted onto the hemisphere.
      const float r = std::sqrt(u1), phi = 6.2831853f * u2;
      const float x = r * std::cos(phi), y = r * std::sin(phi), z = std::sqrt(std::max(0.0f, 1 - u1));
      const float d[3] = {t[0] * x + b[0] * y + nn[0] * z, t[1] * x + b[1] * y + nn[1] * z, t[2] * x + b[2] * y + nn[2] * z};
      if (!mesh.occluded(o, d, 0.0f, distance)) open++;
    }
    out[i] = (float)open / total;
  });
}

void thickness(const Mesh& mesh, const float* points, const float* normals, size_t n, int rays, float distance, float bias, float* out) {
  rays = std::max(1, rays);
  const float cosMax = std::cos(30.0f * 3.14159265f / 180.0f);
  parallelFor(n, [&](size_t i) {
    float nn[3] = {-normals[i * 3], -normals[i * 3 + 1], -normals[i * 3 + 2]};
    const float len = std::sqrt(nn[0] * nn[0] + nn[1] * nn[1] + nn[2] * nn[2]);
    if (len < 1e-8f) {
      out[i] = distance;
      return;
    }
    nn[0] /= len;
    nn[1] /= len;
    nn[2] /= len;
    float t[3], b[3];
    basis(nn, t, b);
    const float o[3] = {points[i * 3] + nn[0] * bias, points[i * 3 + 1] + nn[1] * bias, points[i * 3 + 2] + nn[2] * bias};
    const uint32_t seed = hash((uint32_t)i * 7919u + 3u);
    double sum = 0;
    for (int k = 0; k < rays; k++) {
      // The first ray goes straight in; the rest spread evenly over the cone (a Fibonacci spiral).
      const float z = k == 0 ? 1.0f : 1.0f - (1.0f - cosMax) * ((k + unit(seed)) / rays);
      const float r = std::sqrt(std::max(0.0f, 1 - z * z)), phi = k * 2.399963f + unit(hash(seed)) * 6.2831853f;
      const float x = r * std::cos(phi), y = r * std::sin(phi);
      const float d[3] = {t[0] * x + b[0] * y + nn[0] * z, t[1] * x + b[1] * y + nn[1] * z, t[2] * x + b[2] * y + nn[2] * z};
      RayHit h = mesh.intersect(o, d, 0.0f, distance);
      sum += h.t >= 0 ? h.t + bias : distance;
    }
    out[i] = (float)(sum / rays);
  });
}

void raycast(const Mesh& mesh, const float* rays, size_t n, float tnear, float tfar, float* t, int32_t* prim, float* normal) {
  parallelFor(n, [&](size_t i) {
    const float* r = rays + i * 6;
    RayHit h = mesh.intersect(r, r + 3, tnear, tfar);
    t[i] = h.t;
    prim[i] = h.prim;
    float l = std::sqrt(h.ng[0] * h.ng[0] + h.ng[1] * h.ng[1] + h.ng[2] * h.ng[2]);
    if (l < 1e-20f) l = 1;
    normal[i * 3] = h.ng[0] / l;
    normal[i * 3 + 1] = h.ng[1] / l;
    normal[i * 3 + 2] = h.ng[2] / l;
  });
}
