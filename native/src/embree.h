// Intel Embree, loaded at run time from the "embree" folder next to the core
// (like Open Image Denoise). Without it the core still runs; ray queries are
// then refused and the app keeps its own (GPU or JavaScript) way.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

struct RayHit {
  /** Distance along the ray, or -1 for a miss. */
  float t = -1;
  /** Triangle index, or -1. */
  int32_t prim = -1;
  /** Barycentrics of the hit. */
  float u = 0, v = 0;
  /** Geometric normal (not normalised), as Embree gives it. */
  float ng[3] = {0, 0, 0};
};

/** One triangle mesh, built into an Embree scene. */
class Mesh {
 public:
  ~Mesh();
  bool build(const float* positions, size_t vertices, const uint32_t* indices, size_t triangles, std::string& error);
  RayHit intersect(const float o[3], const float d[3], float tnear, float tfar) const;
  bool occluded(const float o[3], const float d[3], float tnear, float tfar) const;
  size_t triangles() const { return tris; }

 private:
  void* scene = nullptr;
  size_t tris = 0;
};

struct Embree {
  bool load(const std::wstring& dir);
  std::string version;
  /** Why it isn't loaded, when it isn't. */
  std::string why;
};

/** Loaded and ready. */
bool embreeReady();
