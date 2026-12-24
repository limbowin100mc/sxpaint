// sxcore: sxpaint's native core. It reads requests on stdin and answers on
// stdout, one frame each:
//
//   u32 header length, u32 payload length, header (JSON), payload (bytes)
//
// The header names the operation ("op") and carries a request "id" that the
// answer repeats; the payload carries pixel buffers. The app runs the core
// as its own process, so if it crashes the document is untouched and the
// next request starts it again.
#include <fcntl.h>
#include <io.h>

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <chrono>
#include <map>
#include <memory>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

#include "denoise.h"
#include "embree.h"
#include "json.h"
#include "rays.h"
#include "softbody.h"
#include "threads.h"
#include "tracer.h"

static const char* VERSION = "0.2.0";

static bool readAll(void* dst, size_t n) {
  auto* p = static_cast<char*>(dst);
  while (n) {
    size_t got = std::fread(p, 1, n, stdin);
    if (got == 0) return false;
    p += got;
    n -= got;
  }
  return true;
}

static void send(const std::string& header, const void* payload = nullptr, size_t bytes = 0) {
  uint32_t lens[2] = {(uint32_t)header.size(), (uint32_t)bytes};
  std::fwrite(lens, 4, 2, stdout);
  std::fwrite(header.data(), 1, header.size(), stdout);
  if (bytes) std::fwrite(payload, 1, bytes, stdout);
  std::fflush(stdout);
}

static void fail(double id, const std::string& msg) {
  send(JsonOut().set("id", id).set("ok", false).set("error", msg).str());
}

/** Meshes built for ray work, by handle. The oldest go when there are too many. */
static std::map<int, std::unique_ptr<Mesh>> meshes;
static int nextMesh = 1;
static const size_t MAX_MESHES = 16;

static Mesh* findMesh(const Json& req, double id) {
  auto it = meshes.find((int)req.number("mesh", -1));
  if (it != meshes.end()) return it->second.get();
  fail(id, "No mesh " + std::to_string((int)req.number("mesh", -1)) + " in the core (build it with mesh_build).");
  return nullptr;
}

static double since(std::chrono::steady_clock::time_point t0) {
  return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
}

static std::wstring exeDir() {
  wchar_t buf[MAX_PATH];
  DWORD n = GetModuleFileNameW(nullptr, buf, MAX_PATH);
  std::wstring p(buf, n);
  return p.substr(0, p.find_last_of(L"\\/"));
}

/** Reads `count` RGBA pixels in `format` ("half" or "float") from the payload at `off`. */
static bool takeImage(const std::vector<char>& payload, size_t& off, int w, int h, bool half, Image& img) {
  const size_t n = (size_t)w * h * 4, bytes = n * (half ? 2 : 4);
  if (off + bytes > payload.size()) return false;
  img.w = w;
  img.h = h;
  img.px.resize(n);
  if (half) halfToFloat(reinterpret_cast<const uint16_t*>(payload.data() + off), img.px.data(), n);
  else std::memcpy(img.px.data(), payload.data() + off, bytes);
  off += bytes;
  return true;
}

int main() {
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  // No crash dialogs: the app sees the exit and reports it.
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);

  Oidn oidn;
  const bool haveOidn = oidn.load(exeDir() + L"\\oidn");
  Embree embree;
  const bool haveEmbree = embree.load(exeDir() + L"\\embree");

  // The path tracer hands out clean pictures with it.
  const Cleaner clean = [&](const DenoiseInput& in, Image& out) {
    std::string error;
    if (haveOidn && oidn.run(in, out, error)) return true;
    denoiseBuiltIn(in, out, 4);
    return false;
  };

  for (;;) {
    uint32_t lens[2];
    if (!readAll(lens, 8)) return 0;
    if (lens[0] > (1u << 20) || lens[1] > (1u << 31)) return 2;
    std::string header(lens[0], '\0');
    std::vector<char> payload(lens[1]);
    if (!readAll(header.data(), lens[0]) || (lens[1] && !readAll(payload.data(), lens[1]))) return 0;
    Json req;
    if (!parseJson(header, req)) {
      fail(-1, "The request header isn't JSON.");
      continue;
    }
    const double id = req.number("id", -1);
    const std::string op = req.text("op");
    setThreads((int)req.number("threads", 0));

    if (op.rfind("rt_", 0) == 0) {
      // The path tracer. The app runs a second core for it, so a denoise never waits for a picture or the other way round.
      JsonOut res;
      res.set("id", id).set("ok", true);
      std::vector<char> out;
      std::string error;
      if (op == "rt_free" && haveOidn) oidn.forget();
      if (tracerOp(op, req, payload, res, out, error, clean)) send(res.str(), out.data(), out.size());
      else fail(id, error);
    } else if (op == "info") {
      send(JsonOut()
               .set("id", id)
               .set("ok", true)
               .set("version", VERSION)
               .set("threads", (double)threadCount())
               .set("oidn", haveOidn)
               .set("oidn_version", haveOidn ? oidn.version : std::string())
               .set("oidn_device", haveOidn ? oidn.device : std::string())
               .set("embree", haveEmbree)
               .set("embree_version", haveEmbree ? embree.version : std::string())
               .set("embree_why", haveEmbree ? std::string() : embree.why)
               .set("meshes", (double)meshes.size())
               .set("jolt", joltAvailable())
               .set("jolt_version", std::string(joltVersion()))
               .set("pid", (double)GetCurrentProcessId())
               .str());
    } else if (op == "denoise") {
      const int w = (int)req.number("width"), h = (int)req.number("height");
      const bool half = req.text("format", "float") == "half";
      const bool aux = req.flag("aux");
      if (w <= 0 || h <= 0 || (size_t)w * h > 64u * 1024 * 1024) {
        fail(id, "width and height must give between 1 and 64 million pixels.");
        continue;
      }
      DenoiseInput in;
      in.hdr = req.flag("hdr", true);
      size_t off = 0;
      if (!takeImage(payload, off, w, h, half, in.color) ||
          (aux && (!takeImage(payload, off, w, h, half, in.albedo) || !takeImage(payload, off, w, h, half, in.normal)))) {
        fail(id, "The payload is smaller than the pictures the header describes.");
        continue;
      }
      if (aux && req.flag("normal_packed")) {
        unpackNormals(in.normal, in.albedo);
      }
      const auto t0 = std::chrono::steady_clock::now();
      if (req.flag("clamp", true)) clampFireflies(in.color);
      Image out;
      std::string engine = "built-in", error;
      bool wantOidn = req.text("engine", "auto") != "built-in";
      if (haveOidn && wantOidn && oidn.run(in, out, error)) engine = "oidn";
      else denoiseBuiltIn(in, out, (int)req.number("iterations", 5));
      const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
      JsonOut res;
      res.set("id", id).set("ok", true).set("engine", engine).set("ms", ms).set("width", (double)w).set("height", (double)h);
      if (!error.empty()) res.set("oidn_error", error);
      send(res.str(), out.px.data(), out.px.size() * 4);
    } else if (op == "mesh_build") {
      // Payload: positions (float xyz per vertex), then indices (uint32, three per triangle).
      const size_t v = (size_t)req.number("vertices"), t = (size_t)req.number("triangles");
      if (!haveEmbree) {
        fail(id, "Embree isn't installed in the native core (" + embree.why + ").");
        continue;
      }
      if (!v || !t || v > 64u * 1024 * 1024 || t > 64u * 1024 * 1024 || payload.size() != v * 12 + t * 12) {
        fail(id, "vertices and triangles must match the payload: 12 bytes a vertex, then 12 a triangle.");
        continue;
      }
      const auto t0 = std::chrono::steady_clock::now();
      auto mesh = std::make_unique<Mesh>();
      std::string error;
      if (!mesh->build(reinterpret_cast<const float*>(payload.data()), v, reinterpret_cast<const uint32_t*>(payload.data() + v * 12), t, error)) {
        fail(id, error);
        continue;
      }
      while (meshes.size() >= MAX_MESHES) meshes.erase(meshes.begin());
      const int handle = nextMesh++;
      meshes[handle] = std::move(mesh);
      send(JsonOut().set("id", id).set("ok", true).set("mesh", (double)handle).set("ms", since(t0)).str());
    } else if (op == "mesh_free") {
      meshes.erase((int)req.number("mesh", -1));
      send(JsonOut().set("id", id).set("ok", true).set("meshes", (double)meshes.size()).str());
    } else if (op == "occlusion") {
      // Payload: points (float xyz), then normals (float xyz). Answer: one float per point, 1 = open sky.
      Mesh* mesh = findMesh(req, id);
      if (!mesh) continue;
      const size_t n = (size_t)req.number("count");
      if (!n || payload.size() != n * 24) {
        fail(id, "count must match the payload: 24 bytes a point (position, then normal).");
        continue;
      }
      const int rays = std::clamp((int)req.number("rays", 64), 1, 4096);
      const float distance = (float)req.number("distance", 1e30), bias = (float)req.number("bias", 1e-4);
      const auto t0 = std::chrono::steady_clock::now();
      std::vector<float> out(n);
      const float* pts = reinterpret_cast<const float*>(payload.data());
      occlusion(*mesh, pts, pts + n * 3, n, rays, distance, bias, out.data());
      send(JsonOut().set("id", id).set("ok", true).set("ms", since(t0)).set("rays", (double)rays).str(), out.data(), n * 4);
    } else if (op == "thickness") {
      // Payload: points (float xyz), then outward normals (float xyz). Answer: one float per point, the distance through.
      Mesh* mesh = findMesh(req, id);
      if (!mesh) continue;
      const size_t n = (size_t)req.number("count");
      if (!n || payload.size() != n * 24) {
        fail(id, "count must match the payload: 24 bytes a point (position, then normal).");
        continue;
      }
      const int rays = std::clamp((int)req.number("rays", 16), 1, 1024);
      const float distance = (float)req.number("distance", 1e30), bias = (float)req.number("bias", 1e-4);
      const auto t0 = std::chrono::steady_clock::now();
      std::vector<float> out(n);
      const float* pts = reinterpret_cast<const float*>(payload.data());
      thickness(*mesh, pts, pts + n * 3, n, rays, distance, bias, out.data());
      send(JsonOut().set("id", id).set("ok", true).set("ms", since(t0)).str(), out.data(), n * 4);
    } else if (op == "raycast") {
      // Payload: six floats a ray (origin, direction). Answer: distances (float, -1 = miss), triangles (int32), unit normals (float xyz).
      Mesh* mesh = findMesh(req, id);
      if (!mesh) continue;
      const size_t n = (size_t)req.number("count");
      if (!n || payload.size() != n * 24) {
        fail(id, "count must match the payload: 24 bytes a ray (origin, then direction).");
        continue;
      }
      const auto t0 = std::chrono::steady_clock::now();
      std::vector<char> out(n * 20);
      float* t = reinterpret_cast<float*>(out.data());
      int32_t* prim = reinterpret_cast<int32_t*>(out.data() + n * 4);
      float* nrm = reinterpret_cast<float*>(out.data() + n * 8);
      raycast(*mesh, reinterpret_cast<const float*>(payload.data()), n, (float)req.number("near", 0), (float)req.number("far", 1e30), t, prim, nrm);
      send(JsonOut().set("id", id).set("ok", true).set("ms", since(t0)).str(), out.data(), out.size());
    } else if (op == "softbody") {
      // Payload: positions (float xyz), indices (uint32 ×3), pins (float per vertex), then each collider's
      // positions and indices, sized by "colliders": "v,t;v,t". Answer: frames × vertices × xyz floats.
      if (!joltAvailable()) {
        fail(id, "The native core was built without Jolt.");
        continue;
      }
      SoftBodyRequest sb;
      const size_t v = (size_t)req.number("vertices"), t = (size_t)req.number("triangles");
      size_t need = v * 12 + t * 12 + v * 4;
      std::vector<std::pair<size_t, size_t>> cs;
      const std::string list = req.text("colliders");
      for (size_t at = 0; at < list.size();) {
        size_t end = list.find(';', at);
        if (end == std::string::npos) end = list.size();
        const std::string part = list.substr(at, end - at);
        const size_t comma = part.find(',');
        if (comma != std::string::npos) {
          const size_t cv = std::stoul(part.substr(0, comma)), ct = std::stoul(part.substr(comma + 1));
          cs.emplace_back(cv, ct);
          need += cv * 12 + ct * 12;
        }
        at = end + 1;
      }
      if (!v || !t || v > 4u * 1024 * 1024 || payload.size() != need) {
        fail(id, "vertices, triangles and colliders must match the payload.");
        continue;
      }
      const char* p = payload.data();
      auto takeF = [&](std::vector<float>& dst, size_t n) { dst.resize(n); std::memcpy(dst.data(), p, n * 4); p += n * 4; };
      auto takeU = [&](std::vector<uint32_t>& dst, size_t n) { dst.resize(n); std::memcpy(dst.data(), p, n * 4); p += n * 4; };
      takeF(sb.positions, v * 3);
      takeU(sb.indices, t * 3);
      takeF(sb.pin, v);
      for (auto [cv, ct] : cs) {
        SoftBodyRequest::Collider c;
        takeF(c.positions, cv * 3);
        takeU(c.indices, ct * 3);
        sb.colliders.push_back(std::move(c));
      }
      sb.frames = (int)req.number("frames", 48);
      sb.fps = (float)req.number("fps", 24);
      sb.substeps = (int)req.number("substeps", 4);
      sb.iterations = (int)req.number("iterations", 8);
      sb.stretch = (float)req.number("stretch", 0);
      sb.shear = (float)req.number("shear", 0);
      sb.bend = (float)req.number("bend", 0.01);
      sb.dihedral = req.text("bend_type") == "dihedral";
      sb.pressure = (float)req.number("pressure", 0);
      sb.damping = (float)req.number("damping", 0.1);
      sb.friction = (float)req.number("friction", 0.4);
      sb.restitution = (float)req.number("restitution", 0);
      sb.density = (float)req.number("density", 0.3);
      sb.radius = (float)req.number("radius", 0.005);
      sb.gravity[0] = (float)req.number("gx", 0);
      sb.gravity[1] = (float)req.number("gy", -9.81);
      sb.gravity[2] = (float)req.number("gz", 0);
      sb.wind[0] = (float)req.number("wx", 0);
      sb.wind[1] = (float)req.number("wy", 0);
      sb.wind[2] = (float)req.number("wz", 0);
      sb.gust = (float)req.number("gust", 0.4);
      sb.seed = (uint32_t)req.number("seed", 1);
      if ((size_t)(std::max)(1, sb.frames) * v * 12 > (1u << 31) - 1024) {
        fail(id, "Too many frames for that many vertices (the answer would pass 2 GB).");
        continue;
      }
      SoftBodyResult res;
      std::string error;
      if (!simulateSoftBody(sb, res, error)) {
        fail(id, error);
        continue;
      }
      send(JsonOut().set("id", id).set("ok", true).set("ms", res.ms).set("frames", (double)sb.frames).set("constraints", (double)res.constraints).str(),
           res.positions.data(), res.positions.size() * 4);
    } else if (op == "crash") {
      // For tests of crash isolation: dies the way a native bug would.
      std::fflush(stdout);
      volatile int* p = nullptr;
      *p = 1;
    } else if (op == "quit") {
      send(JsonOut().set("id", id).set("ok", true).str());
      return 0;
    } else {
      fail(id, "Unknown operation \"" + op + "\".");
    }
  }
}
