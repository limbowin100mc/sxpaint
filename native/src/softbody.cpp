#include "softbody.h"
#include "threads.h"

// Jolt first: its headers set up the SIMD and platform macros.
#include <Jolt/Jolt.h>

#include <Jolt/Core/Factory.h>
#include <Jolt/Core/JobSystemThreadPool.h>
#include <Jolt/Core/TempAllocator.h>
#include <Jolt/Physics/Body/BodyCreationSettings.h>
#include <Jolt/Physics/Collision/Shape/MeshShape.h>
#include <Jolt/Physics/PhysicsSettings.h>
#include <Jolt/Physics/PhysicsSystem.h>
#include <Jolt/Physics/SoftBody/SoftBodyCreationSettings.h>
#include <Jolt/Physics/SoftBody/SoftBodyMotionProperties.h>
#include <Jolt/Physics/SoftBody/SoftBodySharedSettings.h>
#include <Jolt/RegisterTypes.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <memory>
#include <mutex>
#include <thread>

using namespace JPH;

namespace {
namespace Layers {
constexpr ObjectLayer STILL = 0;
constexpr ObjectLayer MOVING = 1;
constexpr uint COUNT = 2;
}  // namespace Layers

class PairFilter final : public ObjectLayerPairFilter {
 public:
  bool ShouldCollide(ObjectLayer a, ObjectLayer b) const override { return a == Layers::MOVING || b == Layers::MOVING; }
};

class BroadLayers final : public BroadPhaseLayerInterface {
 public:
  uint GetNumBroadPhaseLayers() const override { return 2; }
  BroadPhaseLayer GetBroadPhaseLayer(ObjectLayer l) const override { return BroadPhaseLayer((BroadPhaseLayer::Type)l); }
#if defined(JPH_EXTERNAL_PROFILE) || defined(JPH_PROFILE_ENABLED)
  const char* GetBroadPhaseLayerName(BroadPhaseLayer l) const override { return l.GetValue() ? "moving" : "still"; }
#endif
};

class ObjectVsBroad final : public ObjectVsBroadPhaseLayerFilter {
 public:
  bool ShouldCollide(ObjectLayer o, BroadPhaseLayer b) const override { return o == Layers::MOVING || b.GetValue() == Layers::MOVING; }
};

std::once_flag once;

void init() {
  std::call_once(once, [] {
    RegisterDefaultAllocator();
    Factory::sInstance = new Factory();
    RegisterTypes();
  });
}

/** Smooth noise in time and space for gusts, -1..1 (sums of sines with seeded phases). */
float gustNoise(uint32_t seed, float t, float x, float y, float z) {
  float s = 0;
  uint32_t h = seed * 2654435761u + 1;
  for (int k = 0; k < 4; k++) {
    h = h * 1664525u + 1013904223u;
    const float ph = (h >> 8) * (6.2831853f / 16777216.0f);
    const float f = 0.6f * (float)(k + 1);
    s += std::sin(t * f * 2.1f + x * f * 1.7f + y * f * 0.9f + z * f * 1.3f + ph) / (k + 1);
  }
  return s / 2.08f;
}
}  // namespace

bool joltAvailable() { return true; }
const char* joltVersion() {
  static std::string v = std::to_string(JPH_VERSION_MAJOR) + "." + std::to_string(JPH_VERSION_MINOR) + "." + std::to_string(JPH_VERSION_PATCH);
  return v.c_str();
}

bool simulateSoftBody(const SoftBodyRequest& req, SoftBodyResult& out, std::string& error) {
  const auto t0 = std::chrono::steady_clock::now();
  const size_t V = req.positions.size() / 3, T = req.indices.size() / 3;
  if (V < 3 || T < 1) {
    error = "A soft body needs at least one triangle.";
    return false;
  }
  init();

  // The shape: vertices with masses from their share of the surface, pins massless.
  Ref<SoftBodySharedSettings> shared = new SoftBodySharedSettings;
  std::vector<float> area(V, 0.0f);
  for (size_t t = 0; t < T; t++) {
    const uint32_t a = req.indices[t * 3], b = req.indices[t * 3 + 1], c = req.indices[t * 3 + 2];
    if (a >= V || b >= V || c >= V) {
      error = "A triangle names a vertex that doesn't exist.";
      return false;
    }
    const Vec3 pa(req.positions[a * 3], req.positions[a * 3 + 1], req.positions[a * 3 + 2]);
    const Vec3 pb(req.positions[b * 3], req.positions[b * 3 + 1], req.positions[b * 3 + 2]);
    const Vec3 pc(req.positions[c * 3], req.positions[c * 3 + 1], req.positions[c * 3 + 2]);
    const float ar = 0.5f * (pb - pa).Cross(pc - pa).Length();
    area[a] += ar / 3;
    area[b] += ar / 3;
    area[c] += ar / 3;
    if (a != b && b != c && a != c && ar > 1e-12f) shared->AddFace(SoftBodySharedSettings::Face(a, b, c));
  }
  if (shared->mFaces.empty()) {
    error = "The model's triangles all have no area.";
    return false;
  }
  bool anyPin = false;
  for (size_t i = 0; i < V; i++) {
    const bool pinned = i < req.pin.size() && req.pin[i] > 0.5f;
    anyPin |= pinned;
    const float mass = std::max(1e-5f, area[i] * req.density);
    shared->mVertices.push_back(SoftBodySharedSettings::Vertex(Float3(req.positions[i * 3], req.positions[i * 3 + 1], req.positions[i * 3 + 2]), Float3(0, 0, 0), pinned ? 0.0f : 1.0f / mass));
  }
  const float bend = req.bend < 0 ? FLT_MAX : req.bend;
  SoftBodySharedSettings::VertexAttributes attr(req.stretch, req.shear, bend, anyPin ? SoftBodySharedSettings::ELRAType::EuclideanDistance : SoftBodySharedSettings::ELRAType::None, 1.02f);
  // Distance bending: dihedral bending blew up on fine flat grids (40 × 40) at
  // eight iterations, where distance bending stays stable.
  shared->CreateConstraints(&attr, 1, req.bend < 0 ? SoftBodySharedSettings::EBendType::None : req.dihedral ? SoftBodySharedSettings::EBendType::Dihedral : SoftBodySharedSettings::EBendType::Distance);
  if (req.pressure > 0) shared->CalculateVolumeConstraintVolumes();
  shared->Optimize();
  out.constraints = (int)(shared->mEdgeConstraints.size() + shared->mDihedralBendConstraints.size() + shared->mLRAConstraints.size() + shared->mVolumeConstraints.size());

  // The world: colliders are still, the soft body moves.
  // This thread works too, so one fewer beside it (Jolt takes none as well).
  const int threads = std::max(0, std::min(16, threadCount()) - 1);
  TempAllocatorImpl temp(64 * 1024 * 1024);
  JobSystemThreadPool jobs(cMaxPhysicsJobs, cMaxPhysicsBarriers, threads);
  BroadLayers broad;
  ObjectVsBroad objVsBroad;
  PairFilter pairs;
  PhysicsSystem physics;
  physics.Init(1024, 0, 1024, 1024, broad, objVsBroad, pairs);
  physics.SetGravity(Vec3(req.gravity[0], req.gravity[1], req.gravity[2]));
  BodyInterface& bodies = physics.GetBodyInterface();
  for (const auto& c : req.colliders) {
    const size_t cv = c.positions.size() / 3, ct = c.indices.size() / 3;
    if (!cv || !ct) continue;
    VertexList verts;
    verts.reserve(cv);
    for (size_t i = 0; i < cv; i++) verts.push_back(Float3(c.positions[i * 3], c.positions[i * 3 + 1], c.positions[i * 3 + 2]));
    IndexedTriangleList tris;
    tris.reserve(ct);
    for (size_t t = 0; t < ct; t++) {
      if (c.indices[t * 3] >= cv || c.indices[t * 3 + 1] >= cv || c.indices[t * 3 + 2] >= cv) continue;
      tris.push_back(IndexedTriangle(c.indices[t * 3], c.indices[t * 3 + 1], c.indices[t * 3 + 2]));
    }
    MeshShapeSettings ms(std::move(verts), std::move(tris));
    auto made = ms.Create();
    if (made.HasError()) continue;  // A degenerate collider is skipped, not fatal.
    BodyCreationSettings bs(made.Get(), RVec3::sZero(), Quat::sIdentity(), EMotionType::Static, Layers::STILL);
    bs.mFriction = req.friction;
    bodies.CreateAndAddBody(bs, EActivation::DontActivate);
  }
  SoftBodyCreationSettings sb(shared, RVec3::sZero(), Quat::sIdentity(), Layers::MOVING);
  sb.mNumIterations = (uint32)std::clamp(req.iterations, 1, 64);
  sb.mLinearDamping = std::max(0.0f, req.damping);
  sb.mFriction = req.friction;
  sb.mRestitution = req.restitution;
  sb.mPressure = std::max(0.0f, req.pressure);
  sb.mVertexRadius = std::max(0.0f, req.radius);
  sb.mAllowSleeping = false;
  sb.mFacesDoubleSided = true;
  Body* body = bodies.CreateSoftBody(sb);
  if (!body) {
    error = "Jolt couldn't make the soft body (too many bodies?).";
    return false;
  }
  bodies.AddBody(body->GetID(), EActivation::Activate);
  physics.OptimizeBroadPhase();

  auto* motion = static_cast<SoftBodyMotionProperties*>(body->GetMotionProperties());
  const int frames = std::clamp(req.frames, 1, 2400);
  const int sub = std::clamp(req.substeps, 1, 32);
  const float dt = 1.0f / std::max(1.0f, req.fps) / sub;
  out.positions.resize((size_t)frames * V * 3);
  const bool windy = req.wind[0] != 0 || req.wind[1] != 0 || req.wind[2] != 0;
  const Vec3 wind(req.wind[0], req.wind[1], req.wind[2]);
  const auto& faces = shared->mFaces;

  auto record = [&](int f) {
    const RVec3 com = body->GetCenterOfMassPosition();
    const auto& vs = motion->GetVertices();
    float* dst = out.positions.data() + (size_t)f * V * 3;
    for (size_t i = 0; i < V; i++) {
      const RVec3 p = com + vs[i].mPosition;
      dst[i * 3] = (float)p.GetX();
      dst[i * 3 + 1] = (float)p.GetY();
      dst[i * 3 + 2] = (float)p.GetZ();
    }
  };
  record(0);
  float time = 0;
  for (int f = 1; f < frames; f++) {
    for (int s = 0; s < sub; s++) {
      if (windy) {
        // Wind as air drag on each face, along its normal: the part of the
        // air's speed relative to the cloth that pushes on the face.
        BodyLockWrite lock(physics.GetBodyLockInterface(), body->GetID());
        auto& vs = motion->GetVertices();
        const RVec3 com = body->GetCenterOfMassPosition();
        for (const auto& face : faces) {
          auto& a = vs[face.mVertex[0]];
          auto& b = vs[face.mVertex[1]];
          auto& c = vs[face.mVertex[2]];
          Vec3 n = (b.mPosition - a.mPosition).Cross(c.mPosition - a.mPosition);
          const float twice = n.Length();
          if (twice < 1e-12f) continue;
          n /= twice;
          const Vec3 mid = (a.mPosition + b.mPosition + c.mPosition) / 3.0f + Vec3(com);
          const float k = 1.0f + req.gust * gustNoise(req.seed, time, mid.GetX(), mid.GetY(), mid.GetZ());
          const Vec3 rel = wind * k - (a.mVelocity + b.mVelocity + c.mVelocity) / 3.0f;
          const float rn = rel.Dot(n);
          // Pressure drag along the normal, 0.5 · air density 1.2 kg/m³ · area · |v_n| v_n, plus a
          // little skin friction along the face that streams a flag out; shared by the three corners.
          const Vec3 tangent = rel - n * rn;
          const Vec3 force = (n * (std::abs(rn) * rn) + tangent * (0.08f * tangent.Length())) * (0.6f * 0.5f * twice / 3.0f);
          a.mVelocity += force * (a.mInvMass * dt);
          b.mVelocity += force * (b.mInvMass * dt);
          c.mVelocity += force * (c.mInvMass * dt);
        }
      }
      physics.Update(dt, 1, &temp, &jobs);
      time += dt;
    }
    record(f);
  }
  bodies.RemoveBody(body->GetID());
  bodies.DestroyBody(body->GetID());
  out.ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
  return true;
}
