// Soft bodies and cloth on Jolt Physics: a triangle mesh whose vertices move
// under gravity, wind and its own edge, shear, bend and pressure constraints,
// colliding with static meshes. The answer is every vertex's position on every
// frame, for the app's point cache. Units are metres and seconds throughout.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

struct SoftBodyRequest {
  std::vector<float> positions;   // xyz per vertex
  std::vector<uint32_t> indices;  // three per triangle
  std::vector<float> pin;         // 0..1 per vertex: 1 holds it where it is
  struct Collider {
    std::vector<float> positions;
    std::vector<uint32_t> indices;
  };
  std::vector<Collider> colliders;
  int frames = 48;
  float fps = 24;
  int substeps = 4;
  int iterations = 8;
  /** Stretch, shear and bend compliance (inverse stiffness, m/N); bend < 0 turns bending off. */
  float stretch = 0, shear = 0, bend = 0.01f;
  /** Dihedral bending (stiffer folds, less stable) instead of distance bending. */
  bool dihedral = false;
  /** Inflation for closed shapes (Jolt's n·R·T), 0 for cloth. */
  float pressure = 0;
  float damping = 0.1f, friction = 0.4f, restitution = 0;
  /** Mass per square metre of surface. */
  float density = 0.3f;
  /** Collision thickness, metres. */
  float radius = 0.005f;
  float gravity[3] = {0, -9.81f, 0};
  /** Wind velocity (m/s), how much it gusts (0..1), and a seed for the gusts. */
  float wind[3] = {0, 0, 0};
  float gust = 0.4f;
  uint32_t seed = 1;
};

struct SoftBodyResult {
  /** frames × vertices × xyz, frame 0 the rest pose. */
  std::vector<float> positions;
  double ms = 0;
  int constraints = 0;
};

/** False when the core was built without Jolt. */
bool joltAvailable();
const char* joltVersion();

/** Runs the simulation. Returns false with `error` set when the request can't run. */
bool simulateSoftBody(const SoftBodyRequest& req, SoftBodyResult& out, std::string& error);
