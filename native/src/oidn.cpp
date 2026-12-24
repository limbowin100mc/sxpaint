// Open Image Denoise, loaded at run time from the "oidn" folder next to the
// core. The core builds and runs without it; when the folder is there,
// denoising switches to OIDN's trained filter (on the GPU when it can).
#include "denoise.h"
#include "threads.h"

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <cstring>

namespace {
// The parts of the OIDN 2 C API the core uses.
typedef void* Device;
typedef void* Buffer;
typedef void* Filter;
enum { DEVICE_DEFAULT = 0 };
enum { FORMAT_FLOAT3 = 3 };
enum { ERROR_NONE = 0 };

struct Api {
  Device (*newDevice)(int);
  void (*commitDevice)(Device);
  int (*getDeviceError)(Device, const char**);
  int (*getDeviceInt)(Device, const char*);
  void (*releaseDevice)(Device);
  void (*setDeviceInt)(Device, const char*, int);
  void (*setDeviceBool)(Device, const char*, bool);
  Buffer (*newBuffer)(Device, size_t);
  void (*writeBuffer)(Buffer, size_t, size_t, const void*);
  void (*readBuffer)(Buffer, size_t, size_t, void*);
  void (*releaseBuffer)(Buffer);
  Filter (*newFilter)(Device, const char*);
  void (*setFilterImage)(Filter, const char*, Buffer, int, size_t, size_t, size_t, size_t, size_t);
  void (*setFilterBool)(Filter, const char*, bool);
  void (*setFilterInt)(Filter, const char*, int);
  void (*commitFilter)(Filter);
  void (*executeFilter)(Filter);
  void (*releaseFilter)(Filter);
} api;

Device dev = nullptr;
bool onCpu = false;
/** Threads the CPU device was made with. */
int devThreads = 0;

/** A filter with its buffers, ready for pictures of one size. */
struct Kit {
  int w = 0, h = 0;
  bool aux = false, hdr = false;
  Buffer color = nullptr, result = nullptr, albedo = nullptr, normal = nullptr;
  Filter filter = nullptr;
  void free() {
    if (filter) api.releaseFilter(filter);
    for (Buffer b : {color, result, albedo, normal})
      if (b) api.releaseBuffer(b);
  }
};
std::vector<Kit> kits;
const size_t KITS = 4, KEEP_PIXELS = 1500 * 1000;

/** A device ready to use, or null. OIDN fixes a CPU device's threads when it is made. */
Device makeDevice() {
  Device d = api.newDevice(DEVICE_DEFAULT);
  if (!d) return nullptr;
  devThreads = threadCount();
  if (api.setDeviceInt) api.setDeviceInt(d, "numThreads", devThreads);
  // Pinned to cores, its threads would fight for them with whatever else runs there.
  if (api.setDeviceBool) api.setDeviceBool(d, "setAffinity", false);
  // Graphics devices don't know those two settings; what they say about them doesn't matter.
  const char* msg = nullptr;
  api.getDeviceError(d, &msg);
  api.commitDevice(d);
  if (api.getDeviceError(d, &msg) != ERROR_NONE) {
    api.releaseDevice(d);
    return nullptr;
  }
  onCpu = api.getDeviceInt(d, "type") == 1;
  return d;
}

template <class T>
bool bind(HMODULE lib, T& fn, const char* name) {
  fn = reinterpret_cast<T>(GetProcAddress(lib, name));
  return fn != nullptr;
}

const char* typeName(int t) {
  switch (t) {
    case 1: return "cpu";
    case 2: return "sycl";
    case 3: return "cuda";
    case 4: return "hip";
    case 5: return "metal";
    default: return "unknown";
  }
}
}  // namespace

bool Oidn::load(const std::wstring& dir) {
  std::wstring dll = dir + L"\\OpenImageDenoise.dll";
  if (GetFileAttributesW(dll.c_str()) == INVALID_FILE_ATTRIBUTES) return false;
  // Its own libraries (the core, the devices, TBB) sit beside it.
  SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_USER_DIRS);
  AddDllDirectory(dir.c_str());
  HMODULE h = LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
  if (!h) return false;
  bool ok = bind(h, api.newDevice, "oidnNewDevice") && bind(h, api.commitDevice, "oidnCommitDevice") &&
            bind(h, api.getDeviceError, "oidnGetDeviceError") && bind(h, api.getDeviceInt, "oidnGetDeviceInt") &&
            bind(h, api.releaseDevice, "oidnReleaseDevice") && bind(h, api.newBuffer, "oidnNewBuffer") &&
            bind(h, api.writeBuffer, "oidnWriteBuffer") && bind(h, api.readBuffer, "oidnReadBuffer") &&
            bind(h, api.releaseBuffer, "oidnReleaseBuffer") && bind(h, api.newFilter, "oidnNewFilter") &&
            bind(h, api.setFilterImage, "oidnSetFilterImage") && bind(h, api.setFilterBool, "oidnSetFilterBool") &&
            bind(h, api.setFilterInt, "oidnSetFilterInt") && bind(h, api.commitFilter, "oidnCommitFilter") &&
            bind(h, api.executeFilter, "oidnExecuteFilter") && bind(h, api.releaseFilter, "oidnReleaseFilter");
  if (!ok) return false;
  bind(h, api.setDeviceInt, "oidnSetDeviceInt");
  bind(h, api.setDeviceBool, "oidnSetDeviceBool");
  dev = makeDevice();
  if (!dev) return false;
  this->device = typeName(api.getDeviceInt(dev, "type"));
  int major = api.getDeviceInt(dev, "versionMajor"), minor = api.getDeviceInt(dev, "versionMinor"),
      patch = api.getDeviceInt(dev, "versionPatch");
  version = std::to_string(major) + "." + std::to_string(minor) + "." + std::to_string(patch);
  lib = h;
  return true;
}

void Oidn::forget() {
  for (Kit& k : kits) k.free();
  kits.clear();
}

bool Oidn::run(const DenoiseInput& in, Image& out, std::string& error) {
  const int w = in.color.w, h = in.color.h;
  const size_t n = (size_t)w * h, bytes = n * 16;
  if (onCpu && devThreads != threadCount()) {
    if (Device d = makeDevice()) {
      forget();
      api.releaseDevice(dev);
      dev = d;
    }
  }
  const bool aux = in.albedo.px.size() == n * 4 && in.normal.px.size() == n * 4;
  // Putting a filter together takes longer than running it on a small picture, so the last few are kept.
  size_t at = 0;
  while (at < kits.size() && !(kits[at].w == w && kits[at].h == h && kits[at].aux == aux && kits[at].hdr == in.hdr)) at++;
  if (at == kits.size()) {
    if (kits.size() >= KITS) {
      kits.front().free();
      kits.erase(kits.begin());
    }
    Kit k;
    k.w = w; k.h = h; k.aux = aux; k.hdr = in.hdr;
    k.color = api.newBuffer(dev, bytes);
    k.result = api.newBuffer(dev, bytes);
    if (aux) {
      k.albedo = api.newBuffer(dev, bytes);
      k.normal = api.newBuffer(dev, bytes);
    }
    k.filter = api.newFilter(dev, "RT");
    // RGB of each RGBA pixel: 16 bytes a pixel.
    api.setFilterImage(k.filter, "color", k.color, FORMAT_FLOAT3, w, h, 0, 16, (size_t)w * 16);
    if (aux) {
      api.setFilterImage(k.filter, "albedo", k.albedo, FORMAT_FLOAT3, w, h, 0, 16, (size_t)w * 16);
      api.setFilterImage(k.filter, "normal", k.normal, FORMAT_FLOAT3, w, h, 0, 16, (size_t)w * 16);
    }
    api.setFilterImage(k.filter, "output", k.result, FORMAT_FLOAT3, w, h, 0, 16, (size_t)w * 16);
    api.setFilterBool(k.filter, "hdr", in.hdr);
    // The guides are averages of many samples: all but free of noise, so OIDN can trust them fully.
    if (aux) api.setFilterBool(k.filter, "cleanAux", true);
    api.commitFilter(k.filter);
    kits.push_back(k);
    at = kits.size() - 1;
  }
  Kit& k = kits[at];
  api.writeBuffer(k.color, 0, bytes, in.color.px.data());
  if (aux) {
    api.writeBuffer(k.albedo, 0, bytes, in.albedo.px.data());
    api.writeBuffer(k.normal, 0, bytes, in.normal.px.data());
  }
  api.executeFilter(k.filter);
  const char* msg = nullptr;
  bool ok = api.getDeviceError(dev, &msg) == ERROR_NONE;
  if (!ok) error = msg ? msg : "OIDN failed";
  out.w = w;
  out.h = h;
  out.px.resize(n * 4);
  if (ok) {
    api.readBuffer(k.result, 0, bytes, out.px.data());
    // OIDN leaves the fourth channel alone; the picture's own alpha goes back in.
    for (size_t i = 0; i < n; i++) out.px[i * 4 + 3] = in.color.px[i * 4 + 3];
  }
  // Large pictures come one at a time, and would hold on to a lot of the card.
  if (!ok || n > KEEP_PIXELS) {
    kits[at].free();
    kits.erase(kits.begin() + at);
  }
  return ok;
}
