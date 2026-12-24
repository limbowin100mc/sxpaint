// Embree 4 through function pointers: the header gives the types, the DLL
// (with TBB beside it) gives the code, so the core builds and runs without it.
#include "embree.h"
#include "threads.h"

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <cstring>

#if !__has_include(<embree4/rtcore.h>)
// Built without Embree's headers (native/third_party/embree missing): no ray work.
bool embreeReady() { return false; }
bool Embree::load(const std::wstring&) {
  why = "built without Embree";
  return false;
}
Mesh::~Mesh() {}
bool Mesh::build(const float*, size_t, const uint32_t*, size_t, std::string& error) {
  error = "Built without Embree.";
  return false;
}
RayHit Mesh::intersect(const float*, const float*, float, float) const { return {}; }
bool Mesh::occluded(const float*, const float*, float, float) const { return false; }
#else
#include <embree4/rtcore.h>

namespace {
struct Api {
  decltype(&rtcNewDevice) newDevice;
  decltype(&rtcReleaseDevice) releaseDevice;
  decltype(&rtcGetDeviceError) getDeviceError;
  decltype(&rtcGetDeviceLastErrorMessage) lastErrorMessage;
  decltype(&rtcGetDeviceProperty) getDeviceProperty;
  decltype(&rtcNewScene) newScene;
  decltype(&rtcReleaseScene) releaseScene;
  decltype(&rtcSetSceneBuildQuality) setSceneBuildQuality;
  decltype(&rtcSetSceneFlags) setSceneFlags;
  decltype(&rtcNewGeometry) newGeometry;
  decltype(&rtcSetNewGeometryBuffer) setNewGeometryBuffer;
  decltype(&rtcCommitGeometry) commitGeometry;
  decltype(&rtcAttachGeometry) attachGeometry;
  decltype(&rtcReleaseGeometry) releaseGeometry;
  decltype(&rtcCommitScene) commitScene;
  decltype(&rtcIntersect1) intersect1;
  decltype(&rtcOccluded1) occluded1;
} api;

RTCDevice device = nullptr;
/** Threads the device builds with (tracing uses the core's own, see rays.cpp). */
int deviceThreads = 0;

template <class T>
bool bind(HMODULE lib, T& fn, const char* name) {
  fn = reinterpret_cast<T>(GetProcAddress(lib, name));
  return fn != nullptr;
}
}  // namespace

bool embreeReady() { return device != nullptr; }

bool Embree::load(const std::wstring& dir) {
  std::wstring dll = dir + L"\\embree4.dll";
  if (GetFileAttributesW(dll.c_str()) == INVALID_FILE_ATTRIBUTES) {
    why = "not installed";
    return false;
  }
  // TBB sits beside it.
  SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_USER_DIRS);
  AddDllDirectory(dir.c_str());
  HMODULE h = LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
  if (!h) {
    why = "embree4.dll didn't load (error " + std::to_string(GetLastError()) + ")";
    return false;
  }
  bool ok = bind(h, api.newDevice, "rtcNewDevice") && bind(h, api.releaseDevice, "rtcReleaseDevice") && bind(h, api.getDeviceError, "rtcGetDeviceError") &&
            bind(h, api.lastErrorMessage, "rtcGetDeviceLastErrorMessage") &&
            bind(h, api.getDeviceProperty, "rtcGetDeviceProperty") && bind(h, api.newScene, "rtcNewScene") &&
            bind(h, api.releaseScene, "rtcReleaseScene") && bind(h, api.setSceneBuildQuality, "rtcSetSceneBuildQuality") &&
            bind(h, api.setSceneFlags, "rtcSetSceneFlags") && bind(h, api.newGeometry, "rtcNewGeometry") &&
            bind(h, api.setNewGeometryBuffer, "rtcSetNewGeometryBuffer") && bind(h, api.commitGeometry, "rtcCommitGeometry") &&
            bind(h, api.attachGeometry, "rtcAttachGeometry") && bind(h, api.releaseGeometry, "rtcReleaseGeometry") &&
            bind(h, api.commitScene, "rtcCommitScene") && bind(h, api.intersect1, "rtcIntersect1") &&
            bind(h, api.occluded1, "rtcOccluded1");
  if (!ok) {
    why = "embree4.dll is missing functions the core needs";
    return false;
  }
  device = api.newDevice(nullptr);
  if (!device) {
    why = "Embree couldn't make a device";
    return false;
  }
  const ssize_t major = api.getDeviceProperty(device, RTC_DEVICE_PROPERTY_VERSION_MAJOR);
  const ssize_t minor = api.getDeviceProperty(device, RTC_DEVICE_PROPERTY_VERSION_MINOR);
  const ssize_t patch = api.getDeviceProperty(device, RTC_DEVICE_PROPERTY_VERSION_PATCH);
  version = std::to_string(major) + "." + std::to_string(minor) + "." + std::to_string(patch);
  return true;
}

Mesh::~Mesh() {
  if (scene) api.releaseScene(static_cast<RTCScene>(scene));
}

bool Mesh::build(const float* positions, size_t vertices, const uint32_t* indices, size_t triangles, std::string& error) {
  if (!device) {
    error = "Embree isn't loaded.";
    return false;
  }
  if (deviceThreads != threadCount()) {
    // Meshes already built keep the old device alive for as long as they need it.
    const std::string config = "threads=" + std::to_string(threadCount());
    if (RTCDevice d = api.newDevice(config.c_str())) {
      api.releaseDevice(device);
      device = d;
      deviceThreads = threadCount();
    }
  }
  for (size_t i = 0; i < triangles * 3; i++) {
    if (indices[i] >= vertices) {
      error = "A triangle names a vertex that doesn't exist.";
      return false;
    }
  }
  RTCScene s = api.newScene(device);
  api.setSceneBuildQuality(s, RTC_BUILD_QUALITY_HIGH);
  api.setSceneFlags(s, RTC_SCENE_FLAG_ROBUST);
  RTCGeometry g = api.newGeometry(device, RTC_GEOMETRY_TYPE_TRIANGLE);
  auto* vb = static_cast<float*>(api.setNewGeometryBuffer(g, RTC_BUFFER_TYPE_VERTEX, 0, RTC_FORMAT_FLOAT3, 3 * sizeof(float), vertices));
  auto* ib = static_cast<uint32_t*>(api.setNewGeometryBuffer(g, RTC_BUFFER_TYPE_INDEX, 0, RTC_FORMAT_UINT3, 3 * sizeof(uint32_t), triangles));
  if (!vb || !ib) {
    api.releaseGeometry(g);
    api.releaseScene(s);
    error = "Embree couldn't take a mesh that big.";
    return false;
  }
  std::memcpy(vb, positions, vertices * 3 * sizeof(float));
  std::memcpy(ib, indices, triangles * 3 * sizeof(uint32_t));
  api.commitGeometry(g);
  api.attachGeometry(s, g);
  api.releaseGeometry(g);
  api.commitScene(s);
  if (api.getDeviceError(device) != RTC_ERROR_NONE) {
    const char* msg = api.lastErrorMessage(device);
    api.releaseScene(s);
    error = std::string("Embree: ") + (msg && *msg ? msg : "error building the mesh");
    return false;
  }
  scene = s;
  tris = triangles;
  return true;
}

RayHit Mesh::intersect(const float o[3], const float d[3], float tnear, float tfar) const {
  RTCRayHit rh;
  rh.ray.org_x = o[0];
  rh.ray.org_y = o[1];
  rh.ray.org_z = o[2];
  rh.ray.dir_x = d[0];
  rh.ray.dir_y = d[1];
  rh.ray.dir_z = d[2];
  rh.ray.tnear = tnear;
  rh.ray.tfar = tfar;
  rh.ray.time = 0;
  rh.ray.mask = 0xFFFFFFFF;
  rh.ray.id = 0;
  rh.ray.flags = 0;
  rh.hit.geomID = RTC_INVALID_GEOMETRY_ID;
  rh.hit.primID = RTC_INVALID_GEOMETRY_ID;
  rh.hit.instID[0] = RTC_INVALID_GEOMETRY_ID;
  api.intersect1(static_cast<RTCScene>(scene), &rh, nullptr);
  RayHit out;
  if (rh.hit.geomID == RTC_INVALID_GEOMETRY_ID) return out;
  out.t = rh.ray.tfar;
  out.prim = (int32_t)rh.hit.primID;
  out.u = rh.hit.u;
  out.v = rh.hit.v;
  out.ng[0] = rh.hit.Ng_x;
  out.ng[1] = rh.hit.Ng_y;
  out.ng[2] = rh.hit.Ng_z;
  return out;
}

bool Mesh::occluded(const float o[3], const float d[3], float tnear, float tfar) const {
  RTCRay r;
  r.org_x = o[0];
  r.org_y = o[1];
  r.org_z = o[2];
  r.dir_x = d[0];
  r.dir_y = d[1];
  r.dir_z = d[2];
  r.tnear = tnear;
  r.tfar = tfar;
  r.time = 0;
  r.mask = 0xFFFFFFFF;
  r.id = 0;
  r.flags = 0;
  api.occluded1(static_cast<RTCScene>(scene), &r, nullptr);
  // Embree marks a blocked ray by setting tfar to -inf.
  return r.tfar < 0;
}
#endif
