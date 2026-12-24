#include "tracer.h"

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <DirectXPackedVector.h>
#include <d3d12.h>
#include <dxgi1_6.h>
#include <wrl/client.h>
#undef small // rpcndr.h makes it a type

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <map>
#include <memory>
#include <stdexcept>
#include <unordered_map>

using Microsoft::WRL::ComPtr;
using std::vector;
using Buffer = ComPtr<ID3D12Resource>;

namespace {

using Clock = std::chrono::steady_clock;
double msSince(Clock::time_point t) { return std::chrono::duration<double, std::milli>(Clock::now() - t).count(); }

/** Pictures come first in the table of views, geometries after them (trace.hlsl's two tables). */
const UINT PICTURES = 4096, GEOMETRIES = 200000;
/** Rows drawn together at least; the shader works in squares of eight. */
const uint32_t BAND = 8;
const uint32_t NONE = 0xffffffffu;
/** Pieces of work timed in one go. */
const UINT TIMES = 128;

float fromHalf(uint16_t h) {
  const uint32_t sign = (uint32_t)(h & 0x8000) << 16, e = (h >> 10) & 31, m = h & 1023;
  if (e == 31) return 0.f; // no light is endless
  if (!e) return (sign ? -1.f : 1.f) * m * 5.9604645e-8f;
  const uint32_t bits = sign | (e + 112) << 23 | m << 13;
  float f;
  std::memcpy(&f, &bits, 4);
  return f;
}

struct Constants {
  float cameraWorld[16], cameraInverse[16], room[4], env[12], rect[4];
  uint32_t size[2], envSize[2];
  uint32_t lights, bounces, envTexels;
  float envIntensity;
  float lens, focus;
  uint32_t guideSamples, seed;
};
static_assert(sizeof(Constants) == 256);

/** One object in a scene as the app sends it. */
struct PartIn {
  uint32_t mesh, material, flags, tint; // tint: a copy's own colour, 0 for none (trace.hlsl tintOf)
  float world[12];
};
static_assert(sizeof(PartIn) == 64);
const uint32_t PART_GLASS = 1, PART_BOTH_SIDES = 2, PART_HOLES = 4;

struct Part { uint32_t geometry, material, index, position, normal, uv, tangent, color, tint; };
/** Where a material's picture numbers are in its floats (trace.hlsl Material). */
const size_t MATERIAL_BYTES = 560;
const size_t PICTURE_AT[] = {3, 11, 24, 25, 26, 27, 40};

struct Mesh {
  Buffer data, tree;
  Part part{};
  uint32_t triangles = 0;
  UINT slot = 0;
  uint64_t bytes = 0, used = 0;
};
struct Picture {
  Buffer data;
  UINT slot = 0;
  uint64_t bytes = 0, used = 0;
};
struct Surroundings {
  Buffer light, alias;
  uint32_t w = 0, h = 0;
  uint64_t bytes = 0, used = 0;
};
struct Lane {
  bool on = false;
  Buffer constants, parts, materials, lights, tree, sums, guides;
  vector<uint32_t> meshes, pictures;
  uint32_t env = 0, w = 0, h = 0, shader = 0, guideSamples = 0;
  /** Rows of the picture that are traced. */
  uint32_t firstRow = 0, lastRow = 0, firstColumn = 0, lastColumn = 0;
  uint32_t samples = 0, row = 0;
  /** What each band of rows took last time, ms. */
  vector<double> cost;
  void restart() { samples = 0; row = firstRow; }
};

struct Tracer {
  ComPtr<ID3D12Device5> dev;
  ComPtr<IDXGIAdapter3> card;
  ComPtr<ID3D12CommandQueue> queue;
  ComPtr<ID3D12CommandAllocator> alloc;
  ComPtr<ID3D12GraphicsCommandList4> list;
  ComPtr<ID3D12Fence> fence;
  ComPtr<ID3D12QueryHeap> clock;
  ComPtr<ID3D12DescriptorHeap> heap;
  ComPtr<ID3D12RootSignature> root, readRoot;
  ComPtr<ID3D12PipelineState> pipes[8], readPipe;
  Buffer ticks, none;
  UINT64 turn = 0, tickRate = 1;
  UINT step = 0;
  HANDLE done = nullptr, rest = nullptr;
  std::wstring folder;
  std::string name, why;
  bool looked = false, supported = false;
  std::unordered_map<uint32_t, Mesh> meshes;
  std::unordered_map<uint32_t, Picture> pictures;
  std::unordered_map<uint32_t, Surroundings> envs;
  vector<UINT> freePictures, freeGeometries;
  UINT nextPicture = 0, nextGeometry = 0;
  Lane lanes[3];
  uint64_t age = 0;
  vector<Buffer> passing;

  void ok(HRESULT hr, const char* what) {
    if (SUCCEEDED(hr)) return;
    HRESULT gone = dev ? dev->GetDeviceRemovedReason() : S_OK;
    char text[200];
    if (gone != S_OK) snprintf(text, sizeof text, "The graphics card was reset while tracing (0x%08lx, %s).", (unsigned long)gone, what);
    else if (hr == E_OUTOFMEMORY || hr == DXGI_ERROR_REMOTE_OUTOFMEMORY) snprintf(text, sizeof text, "The graphics card is out of memory (%s).", what);
    else snprintf(text, sizeof text, "The graphics card refused %s (0x%08lx).", what, (unsigned long)hr);
    throw std::runtime_error(text);
  }

  /** Whether there is a card with ray tracing that shaders can use directly (tier 1.1). Looks once. */
  bool look() {
    if (looked) return supported;
    looked = true;
    wchar_t buf[MAX_PATH];
    std::wstring p(buf, GetModuleFileNameW(nullptr, buf, MAX_PATH));
    folder = p.substr(0, p.find_last_of(L"\\/")) + L"\\tracer\\";
    if (GetFileAttributesW((folder + L"trace0.cso").c_str()) == INVALID_FILE_ATTRIBUTES) { why = "its shaders are not installed"; return false; }
    supported = open();
    return supported;
  }

  bool open() {
    ComPtr<IDXGIFactory6> dx;
    if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&dx)))) { why = "Windows has no DirectX 12 here"; return false; }
    why = "no graphics card with ray tracing (DirectX 12, tier 1.1)";
    for (UINT i = 0;; i++) {
      ComPtr<IDXGIAdapter1> a;
      if (dx->EnumAdapterByGpuPreference(i, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, IID_PPV_ARGS(&a)) != S_OK) return false;
      DXGI_ADAPTER_DESC1 d{};
      a->GetDesc1(&d);
      if (d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
      ComPtr<ID3D12Device5> t;
      if (FAILED(D3D12CreateDevice(a.Get(), D3D_FEATURE_LEVEL_12_0, IID_PPV_ARGS(&t)))) continue;
      D3D12_FEATURE_DATA_D3D12_OPTIONS5 o{};
      D3D12_FEATURE_DATA_SHADER_MODEL sm{D3D_SHADER_MODEL_6_5};
      D3D12_FEATURE_DATA_D3D12_OPTIONS b{};
      t->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS5, &o, sizeof o);
      t->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS, &b, sizeof b);
      if (FAILED(t->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &sm, sizeof sm)) || sm.HighestShaderModel < D3D_SHADER_MODEL_6_5) continue;
      if (o.RaytracingTier < D3D12_RAYTRACING_TIER_1_1 || b.ResourceBindingTier < D3D12_RESOURCE_BINDING_TIER_3) continue;
      dev = t;
      a.As(&card);
      char n[128]{};
      WideCharToMultiByte(CP_UTF8, 0, d.Description, -1, n, sizeof n - 1, nullptr, nullptr);
      name = n;
      break;
    }
    // A compute queue of its own: the desktop draws on the graphics queue beside it.
    D3D12_COMMAND_QUEUE_DESC qd{D3D12_COMMAND_LIST_TYPE_COMPUTE};
    ok(dev->CreateCommandQueue(&qd, IID_PPV_ARGS(&queue)), "a queue");
    ok(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_COMPUTE, IID_PPV_ARGS(&alloc)), "a list");
    ok(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_COMPUTE, alloc.Get(), nullptr, IID_PPV_ARGS(&list)), "a list");
    ok(dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&fence)), "a fence");
    turn = 0;
    if (!done) done = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!rest) rest = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
    D3D12_QUERY_HEAP_DESC hd{D3D12_QUERY_HEAP_TYPE_TIMESTAMP, TIMES * 2};
    ok(dev->CreateQueryHeap(&hd, IID_PPV_ARGS(&clock)), "a timer");
    ok(queue->GetTimestampFrequency(&tickRate), "a timer");
    ticks = buffer(TIMES * 16, D3D12_HEAP_TYPE_READBACK);
    none = buffer(256, D3D12_HEAP_TYPE_DEFAULT, true);
    D3D12_DESCRIPTOR_HEAP_DESC dh{D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, PICTURES + GEOMETRIES, D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE};
    ok(dev->CreateDescriptorHeap(&dh, IID_PPV_ARGS(&heap)), "a table of views");
    step = dev->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
    return true;
  }

  /** After a failure: everything on the card is let go, and the next request starts afresh. */
  void close() {
    for (auto& l : lanes) l = Lane{};
    meshes.clear(); pictures.clear(); envs.clear(); passing.clear();
    freePictures.clear(); freeGeometries.clear();
    nextPicture = nextGeometry = 0;
    for (auto& p : pipes) p.Reset();
    readPipe.Reset(); root.Reset(); readRoot.Reset(); ticks.Reset(); none.Reset(); heap.Reset(); clock.Reset(); fence.Reset(); list.Reset(); alloc.Reset(); queue.Reset(); card.Reset(); dev.Reset();
    looked = false;
  }

  // ── Work for the card ──────────────────────────────────────────────────

  void go() {
    ok(list->Close(), "a list of work");
    ID3D12CommandList* l[] = {list.Get()};
    queue->ExecuteCommandLists(1, l);
    ok(queue->Signal(fence.Get(), ++turn), "a signal");
    if (fence->GetCompletedValue() < turn) {
      ok(fence->SetEventOnCompletion(turn, done), "a wait");
      WaitForSingleObject(done, INFINITE);
    }
    ok(dev->GetDeviceRemovedReason(), "the work");
    ok(alloc->Reset(), "a list of work");
    ok(list->Reset(alloc.Get(), nullptr), "a list of work");
    passing.clear();
  }

  void barrier() {
    D3D12_RESOURCE_BARRIER b{};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    list->ResourceBarrier(1, &b);
  }
  void change(ID3D12Resource* r, D3D12_RESOURCE_STATES from, D3D12_RESOURCE_STATES to) {
    D3D12_RESOURCE_BARRIER b{};
    b.Transition = {r, D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES, from, to};
    list->ResourceBarrier(1, &b);
  }

  Buffer buffer(UINT64 bytes, D3D12_HEAP_TYPE where, bool written = false, D3D12_RESOURCE_STATES state = D3D12_RESOURCE_STATE_COMMON) {
    D3D12_HEAP_PROPERTIES h{where};
    D3D12_RESOURCE_DESC d{};
    d.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    d.Width = std::max<UINT64>(bytes, 256);
    d.Height = d.DepthOrArraySize = d.MipLevels = 1;
    d.SampleDesc.Count = 1;
    d.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    if (written) d.Flags = D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS;
    if (where == D3D12_HEAP_TYPE_UPLOAD) state = D3D12_RESOURCE_STATE_GENERIC_READ;
    if (where == D3D12_HEAP_TYPE_READBACK) state = D3D12_RESOURCE_STATE_COPY_DEST;
    Buffer r;
    ok(dev->CreateCommittedResource(&h, D3D12_HEAP_FLAG_NONE, &d, state, nullptr, IID_PPV_ARGS(&r)), "memory");
    return r;
  }

  Buffer upload(const void* data, UINT64 bytes) {
    Buffer up = buffer(bytes, D3D12_HEAP_TYPE_UPLOAD);
    void* p;
    D3D12_RANGE none{0, 0};
    ok(up->Map(0, &none, &p), "memory");
    if (bytes) std::memcpy(p, data, bytes);
    up->Unmap(0, nullptr);
    return up;
  }
  Buffer onCard(const void* data, UINT64 bytes) {
    Buffer up = upload(data, bytes), r = buffer(bytes, D3D12_HEAP_TYPE_DEFAULT);
    if (bytes) list->CopyBufferRegion(r.Get(), 0, up.Get(), 0, bytes);
    passing.push_back(up);
    return r;
  }

  D3D12_CPU_DESCRIPTOR_HANDLE view(UINT i) {
    auto h = heap->GetCPUDescriptorHandleForHeapStart();
    h.ptr += (SIZE_T)i * step;
    return h;
  }
  static UINT take(vector<UINT>& free, UINT& next, UINT most, const char* what) {
    if (!free.empty()) { UINT s = free.back(); free.pop_back(); return s; }
    if (next >= most) throw std::runtime_error(std::string("Too many ") + what + " in one scene.");
    return next++;
  }

  // ── What scenes are made of ────────────────────────────────────────────

  void dropMesh(uint32_t id) { auto it = meshes.find(id); if (it != meshes.end()) { freeGeometries.push_back(it->second.slot); meshes.erase(it); } }
  void dropPicture(uint32_t id) { auto it = pictures.find(id); if (it != pictures.end()) { freePictures.push_back(it->second.slot); pictures.erase(it); } }

  void addMesh(const Json& req, const vector<char>& payload) {
    const uint32_t id = (uint32_t)req.number("mesh"), v = (uint32_t)req.number("vertices"), n = (uint32_t)req.number("indices");
    const bool uv = req.flag("uv"), tangent = req.flag("tangent"), color = req.flag("color");
    const UINT64 want = (UINT64)v * (24 + (uv ? 8 : 0) + (tangent ? 16 : 0) + (color ? 16 : 0)) + (UINT64)n * 4;
    if (!v || (n ? n : v) % 3 || payload.size() != want) throw std::runtime_error("The mesh's numbers don't match its data.");
    // A bad corner number would have the card read past the end.
    const uint32_t* ix = reinterpret_cast<const uint32_t*>(payload.data() + want - (UINT64)n * 4);
    for (uint32_t i = 0; i < n; i++) if (ix[i] >= v) throw std::runtime_error("The mesh has a corner it doesn't have a point for.");
    dropMesh(id);
    Mesh m;
    uint32_t at = 0;
    auto part = [&](bool has, uint32_t each) { uint32_t a = has ? at : NONE; if (has) at += v * each; return a; };
    m.part.position = part(true, 12); m.part.normal = part(true, 12); m.part.uv = part(uv, 8); m.part.tangent = part(tangent, 16); m.part.color = part(color, 16);
    m.part.index = n ? at : NONE;
    m.triangles = (n ? n : v) / 3;
    m.data = onCard(payload.data(), want);

    D3D12_RAYTRACING_GEOMETRY_DESC g{};
    g.Type = D3D12_RAYTRACING_GEOMETRY_TYPE_TRIANGLES;
    g.Flags = D3D12_RAYTRACING_GEOMETRY_FLAG_OPAQUE;
    g.Triangles.VertexBuffer = {m.data->GetGPUVirtualAddress(), 12};
    g.Triangles.VertexCount = v;
    g.Triangles.VertexFormat = DXGI_FORMAT_R32G32B32_FLOAT;
    if (n) { g.Triangles.IndexBuffer = m.data->GetGPUVirtualAddress() + m.part.index; g.Triangles.IndexCount = n; g.Triangles.IndexFormat = DXGI_FORMAT_R32_UINT; }
    const bool big = m.triangles > 4000;
    D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_DESC b{};
    b.Inputs.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL;
    b.Inputs.Flags = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_PREFER_FAST_TRACE;
    if (big) b.Inputs.Flags |= D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_ALLOW_COMPACTION;
    b.Inputs.NumDescs = 1;
    b.Inputs.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY;
    b.Inputs.pGeometryDescs = &g;
    D3D12_RAYTRACING_ACCELERATION_STRUCTURE_PREBUILD_INFO pi{};
    dev->GetRaytracingAccelerationStructurePrebuildInfo(&b.Inputs, &pi);
    m.tree = buffer(pi.ResultDataMaxSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, true, D3D12_RESOURCE_STATE_RAYTRACING_ACCELERATION_STRUCTURE);
    Buffer work = buffer(pi.ScratchDataSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, true), size, sizeBack;
    b.DestAccelerationStructureData = m.tree->GetGPUVirtualAddress();
    b.ScratchAccelerationStructureData = work->GetGPUVirtualAddress();
    D3D12_RAYTRACING_ACCELERATION_STRUCTURE_POSTBUILD_INFO_DESC post{};
    if (big) {
      size = buffer(8, D3D12_HEAP_TYPE_DEFAULT, true);
      sizeBack = buffer(8, D3D12_HEAP_TYPE_READBACK);
      post.InfoType = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_POSTBUILD_INFO_COMPACTED_SIZE;
      post.DestBuffer = size->GetGPUVirtualAddress();
      change(size.Get(), D3D12_RESOURCE_STATE_COMMON, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
    }
    change(m.data.Get(), D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE);
    list->BuildRaytracingAccelerationStructure(&b, big ? 1 : 0, big ? &post : nullptr);
    barrier();
    uint64_t treeBytes = pi.ResultDataMaxSizeInBytes;
    if (big) {
      change(size.Get(), D3D12_RESOURCE_STATE_UNORDERED_ACCESS, D3D12_RESOURCE_STATE_COPY_SOURCE);
      list->CopyBufferRegion(sizeBack.Get(), 0, size.Get(), 0, 8);
      go();
      UINT64* s;
      ok(sizeBack->Map(0, nullptr, (void**)&s), "memory");
      const UINT64 tight = *s;
      sizeBack->Unmap(0, nullptr);
      if (tight && tight < treeBytes) {
        // Half of a tree is room it was built with.
        Buffer small = buffer(tight, D3D12_HEAP_TYPE_DEFAULT, true, D3D12_RESOURCE_STATE_RAYTRACING_ACCELERATION_STRUCTURE);
        list->CopyRaytracingAccelerationStructure(small->GetGPUVirtualAddress(), m.tree->GetGPUVirtualAddress(), D3D12_RAYTRACING_ACCELERATION_STRUCTURE_COPY_MODE_COMPACT);
        go();
        m.tree = small;
        treeBytes = tight;
      }
    } else go();
    m.slot = take(freeGeometries, nextGeometry, GEOMETRIES, "meshes");
    m.part.geometry = m.slot;
    m.bytes = want + treeBytes;
    m.used = ++age;
    D3D12_SHADER_RESOURCE_VIEW_DESC d{};
    d.Format = DXGI_FORMAT_R32_TYPELESS;
    d.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
    d.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    d.Buffer.NumElements = (UINT)(want / 4);
    d.Buffer.Flags = D3D12_BUFFER_SRV_FLAG_RAW;
    dev->CreateShaderResourceView(m.data.Get(), &d, view(PICTURES + m.slot));
    meshes[id] = std::move(m);
  }

  void addPicture(const Json& req, const vector<char>& payload) {
    const uint32_t id = (uint32_t)req.number("picture"), w = (uint32_t)req.number("width"), h = (uint32_t)req.number("height");
    if (!w || !h || w > 16384 || h > 16384 || payload.size() != (UINT64)w * h * 4) throw std::runtime_error("The picture's size doesn't match its data.");
    dropPicture(id);
    D3D12_HEAP_PROPERTIES hp{D3D12_HEAP_TYPE_DEFAULT};
    D3D12_RESOURCE_DESC d{};
    d.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    d.Width = w; d.Height = h; d.DepthOrArraySize = d.MipLevels = 1; d.SampleDesc.Count = 1;
    d.Format = req.flag("srgb") ? DXGI_FORMAT_R8G8B8A8_UNORM_SRGB : DXGI_FORMAT_R8G8B8A8_UNORM;
    Picture p;
    ok(dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_COPY_DEST, nullptr, IID_PPV_ARGS(&p.data)), "memory for a picture");
    D3D12_PLACED_SUBRESOURCE_FOOTPRINT f{};
    UINT64 total = 0;
    dev->GetCopyableFootprints(&d, 0, 1, 0, &f, nullptr, nullptr, &total);
    Buffer up = buffer(total, D3D12_HEAP_TYPE_UPLOAD);
    char* to;
    D3D12_RANGE nothing{0, 0};
    ok(up->Map(0, &nothing, (void**)&to), "memory");
    for (uint32_t y = 0; y < h; y++) std::memcpy(to + f.Offset + (UINT64)y * f.Footprint.RowPitch, payload.data() + (UINT64)y * w * 4, (size_t)w * 4);
    up->Unmap(0, nullptr);
    D3D12_TEXTURE_COPY_LOCATION a{p.data.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX}, b{up.Get(), D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT};
    b.PlacedFootprint = f;
    list->CopyTextureRegion(&a, 0, 0, 0, &b, nullptr);
    change(p.data.Get(), D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE);
    passing.push_back(up);
    go();
    p.slot = take(freePictures, nextPicture, PICTURES, "pictures");
    p.bytes = total;
    p.used = ++age;
    dev->CreateShaderResourceView(p.data.Get(), nullptr, view(p.slot));
    pictures[id] = std::move(p);
  }

  /** The light of the surroundings, and a table to pick spots of it by how bright they are (Vose's alias method). */
  void addEnv(const Json& req, const vector<char>& payload) {
    const uint32_t id = (uint32_t)req.number("env"), w = (uint32_t)req.number("width"), h = (uint32_t)req.number("height");
    const UINT64 n = (UINT64)w * h;
    const bool half = req.flag("half");
    if (!n || n > 1u << 27 || payload.size() != n * (half ? 8 : 16)) throw std::runtime_error("The surroundings' size doesn't match their data.");
    vector<float> wide;
    if (half) {
      wide.resize(n * 4);
      const uint16_t* h16 = reinterpret_cast<const uint16_t*>(payload.data());
      for (UINT64 i = 0; i < n * 4; i++) wide[i] = fromHalf(h16[i]);
    }
    const float* px = half ? wide.data() : reinterpret_cast<const float*>(payload.data());
    vector<double> weight(n);
    double sum = 0;
    for (uint32_t y = 0; y < h; y++) {
      const double s = std::sin((y + 0.5) / h * 3.14159265358979);
      for (uint32_t x = 0; x < w; x++) {
        const UINT64 i = (UINT64)y * w + x;
        const double l = 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2];
        sum += weight[i] = std::isfinite(l) && l > 0 ? l * s : 0;
      }
    }
    const double least = sum / n * 1e-3 + 1e-30;
    sum += least * n;
    struct Entry { float keep; uint32_t other; float weight, pad; };
    vector<Entry> table(n);
    vector<uint32_t> small, large;
    vector<double> q(n);
    for (UINT64 i = 0; i < n; i++) {
      const double p = (weight[i] + least) / sum;
      table[i] = {1.f, (uint32_t)i, (float)p, 0.f};
      q[i] = p * n;
      (q[i] < 1 ? small : large).push_back((uint32_t)i);
    }
    while (!small.empty() && !large.empty()) {
      const uint32_t s = small.back(), l = large.back();
      small.pop_back();
      table[s].keep = (float)q[s];
      table[s].other = l;
      if ((q[l] -= 1 - q[s]) < 1) { large.pop_back(); small.push_back(l); }
    }
    Surroundings e;
    e.w = w; e.h = h;
    e.light = onCard(px, n * 16);
    e.alias = onCard(table.data(), n * 16);
    go();
    e.bytes = n * 32;
    e.used = ++age;
    envs[id] = std::move(e);
  }

  /** What the scenes use stays; of the rest, the longest unused goes until all of it fits. */
  void trim(uint64_t most) {
    for (auto& l : lanes) {
      if (!l.on) continue;
      for (uint32_t m : l.meshes) if (auto it = meshes.find(m); it != meshes.end()) it->second.used = UINT64_MAX;
      for (uint32_t p : l.pictures) if (auto it = pictures.find(p); it != pictures.end()) it->second.used = UINT64_MAX;
      if (auto it = envs.find(l.env); it != envs.end()) it->second.used = UINT64_MAX;
    }
    uint64_t have = held();
    struct Old { uint64_t used; int kind; uint32_t id; uint64_t bytes; };
    vector<Old> old;
    age++;
    auto gather = [&](auto& all, int kind) { for (auto& [id, x] : all) { if (x.used == UINT64_MAX) x.used = age; else old.push_back({x.used, kind, id, x.bytes}); } };
    gather(meshes, 0); gather(pictures, 1); gather(envs, 2);
    std::sort(old.begin(), old.end(), [](const Old& a, const Old& b) { return a.used < b.used; });
    for (const Old& o : old) {
      if (have <= most) break;
      if (o.kind == 0) dropMesh(o.id); else if (o.kind == 1) dropPicture(o.id); else envs.erase(o.id);
      have -= o.bytes;
    }
  }

  uint64_t held() const {
    uint64_t n = 0;
    for (auto& [id, m] : meshes) n += m.bytes;
    for (auto& [id, p] : pictures) n += p.bytes;
    for (auto& [id, e] : envs) n += e.bytes;
    for (auto& l : lanes) if (l.on) n += (uint64_t)l.w * l.h * (l.guides ? 48 : 16);
    return n;
  }

  // ── Scenes ─────────────────────────────────────────────────────────────

  void setScene(const Json& req, const vector<char>& payload, JsonOut& res) {
    Lane& l = lanes[laneOf(req)];
    const uint32_t parts = (uint32_t)req.number("parts"), mats = (uint32_t)req.number("materials"), lights = (uint32_t)req.number("lights"), env = (uint32_t)req.number("env");
    const size_t lightBytes = 80;
    if (payload.size() != sizeof(Constants) + parts * sizeof(PartIn) + mats * MATERIAL_BYTES + lights * lightBytes) throw std::runtime_error("The scene's numbers don't match its data.");
    Constants c;
    std::memcpy(&c, payload.data(), sizeof c);
    vector<PartIn> in(parts);
    if (parts) std::memcpy(in.data(), payload.data() + sizeof c, parts * sizeof(PartIn));
    vector<uint32_t> M(mats * MATERIAL_BYTES / 4);
    if (mats) std::memcpy(M.data(), payload.data() + sizeof c + parts * sizeof(PartIn), mats * MATERIAL_BYTES);

    // What the card doesn't have (any more) is asked for, and the scene comes again.
    Lane next;
    std::string noMesh, noPicture;
    std::map<uint32_t, bool> asked;
    for (auto& p : in) {
      if (p.material >= mats) throw std::runtime_error("The scene names a material it doesn't have.");
      next.meshes.push_back(p.mesh);
      if (!meshes.count(p.mesh) && !asked[p.mesh]) { asked[p.mesh] = true; noMesh += (noMesh.empty() ? "" : ",") + std::to_string(p.mesh); }
    }
    asked.clear();
    for (uint32_t i = 0; i < mats; i++) for (size_t at : PICTURE_AT) {
      uint32_t& id = M[i * MATERIAL_BYTES / 4 + at];
      if ((int32_t)id < 0) continue;
      auto it = pictures.find(id);
      if (it == pictures.end()) { if (!asked[id]) { asked[id] = true; noPicture += (noPicture.empty() ? "" : ",") + std::to_string(id); } }
      else { next.pictures.push_back(id); id = it->second.slot; }
    }
    const bool noEnv = env && !envs.count(env);
    if (!noMesh.empty() || !noPicture.empty() || noEnv) {
      res.set("ready", false).set("meshes", noMesh).set("pictures", noPicture).set("env", noEnv);
      return;
    }
    if (!c.size[0] || !c.size[1] || (UINT64)c.size[0] * c.size[1] > 1u << 27) throw std::runtime_error("The picture's size is out of range.");
    l = Lane{};
    next.on = true;
    next.env = env;
    next.w = c.size[0]; next.h = c.size[1];
    next.shader = (uint32_t)req.number("shader") & 7;
    next.guideSamples = c.guideSamples;
    next.firstRow = (uint32_t)std::clamp(std::floor(c.rect[1]), 0.f, (float)next.h) / BAND * BAND;
    next.lastRow = (uint32_t)std::clamp(std::ceil(c.rect[1] + c.rect[3]), 0.f, (float)next.h);
    next.firstColumn = (uint32_t)std::clamp(std::floor(c.rect[0]), 0.f, (float)next.w) / 8 * 8;
    next.lastColumn = (uint32_t)std::clamp(std::ceil(c.rect[0] + c.rect[2]), 0.f, (float)next.w);
    // The same picture a moment later (something is being moved) takes about as long as it did.
    if (l.on && l.w == next.w && l.h == next.h && l.shader == next.shader && l.firstRow == next.firstRow && l.lastRow == next.lastRow) next.cost = l.cost;
    else next.cost.assign((next.h + BAND - 1) / BAND, 0);
    if (env) { c.envSize[0] = envs[env].w; c.envSize[1] = envs[env].h; c.envTexels = envs[env].w * envs[env].h; } else c.envIntensity = 0;
    c.lights = lights;

    vector<Part> P(parts);
    vector<D3D12_RAYTRACING_INSTANCE_DESC> I(parts);
    for (uint32_t i = 0; i < parts; i++) {
      const Mesh& m = meshes[in[i].mesh];
      P[i] = m.part;
      P[i].material = in[i].material;
      P[i].tint = in[i].tint;
      auto& d = I[i];
      d = {};
      std::memcpy(d.Transform, in[i].world, 48);
      d.InstanceID = i;
      d.InstanceMask = in[i].flags & PART_GLASS ? 2 : 1;
      if (in[i].flags & PART_BOTH_SIDES) d.Flags |= D3D12_RAYTRACING_INSTANCE_FLAG_TRIANGLE_CULL_DISABLE;
      if (in[i].flags & PART_HOLES) d.Flags |= D3D12_RAYTRACING_INSTANCE_FLAG_FORCE_NON_OPAQUE;
      d.AccelerationStructure = m.tree->GetGPUVirtualAddress();
    }
    next.constants = upload(&c, sizeof c);
    next.parts = onCard(P.data(), P.size() * sizeof(Part));
    next.materials = onCard(M.data(), M.size() * 4);
    next.lights = onCard(payload.data() + payload.size() - lights * lightBytes, lights * lightBytes);
    next.sums = buffer((UINT64)next.w * next.h * 16, D3D12_HEAP_TYPE_DEFAULT, true);
    if (c.guideSamples) next.guides = buffer((UINT64)next.w * next.h * 32, D3D12_HEAP_TYPE_DEFAULT, true);
    Buffer inst = upload(I.data(), I.size() * sizeof(D3D12_RAYTRACING_INSTANCE_DESC));
    D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_DESC t{};
    t.Inputs.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_TOP_LEVEL;
    t.Inputs.Flags = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_PREFER_FAST_TRACE;
    t.Inputs.NumDescs = parts;
    t.Inputs.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY;
    t.Inputs.InstanceDescs = inst->GetGPUVirtualAddress();
    D3D12_RAYTRACING_ACCELERATION_STRUCTURE_PREBUILD_INFO pi{};
    dev->GetRaytracingAccelerationStructurePrebuildInfo(&t.Inputs, &pi);
    next.tree = buffer(pi.ResultDataMaxSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, true, D3D12_RESOURCE_STATE_RAYTRACING_ACCELERATION_STRUCTURE);
    Buffer work = buffer(pi.ScratchDataSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, true);
    t.DestAccelerationStructureData = next.tree->GetGPUVirtualAddress();
    t.ScratchAccelerationStructureData = work->GetGPUVirtualAddress();
    list->BuildRaytracingAccelerationStructure(&t, 0, nullptr);
    barrier();
    go();
    next.restart();
    l = std::move(next);
    trim((uint64_t)(req.number("memory", 2048) * 1048576));
    res.set("ready", true).set("mb", held() / 1048576.0);
  }

  int laneOf(const Json& req) {
    const int i = (int)req.number("lane");
    if (i < 0 || i > 2) throw std::runtime_error("There are three pictures: 0, 1 and 2.");
    return i;
  }

  // ── Tracing ────────────────────────────────────────────────────────────

  vector<char> file(const std::wstring& name) {
    std::ifstream f(folder + name, std::ios::binary);
    vector<char> d((std::istreambuf_iterator<char>(f)), {});
    if (d.empty()) throw std::runtime_error("One of the tracer's shaders is missing.");
    return d;
  }
  ComPtr<ID3D12PipelineState> pipe(const std::wstring& name, ComPtr<ID3D12RootSignature>& sign) {
    const vector<char> cs = file(name);
    if (!sign) ok(dev->CreateRootSignature(0, cs.data(), cs.size(), IID_PPV_ARGS(&sign)), "a shader's layout");
    D3D12_COMPUTE_PIPELINE_STATE_DESC d{};
    d.pRootSignature = sign.Get();
    d.CS = {cs.data(), cs.size()};
    ComPtr<ID3D12PipelineState> p;
    ok(dev->CreateComputePipelineState(&d, IID_PPV_ARGS(&p)), "a shader");
    return p;
  }
  void warm(uint32_t shader) { if (!pipes[shader]) pipes[shader] = pipe(L"trace" + std::to_wstring(shader) + L".cso", root); }

  /** Whose turn it is: the floor's two pictures are small, and their grain is what shows, so they get more samples. */
  Lane* next(uint32_t target) {
    Lane &m = lanes[0], &s = lanes[1], &p = lanes[2];
    const bool floor = s.on && p.on;
    if (m.row == m.firstRow && floor) {
      const uint32_t n = std::min(m.samples, target);
      if (s.samples < 1.5 * n) return &s;
      if (p.samples < 4 * n) return &p;
    }
    return m.samples < target ? &m : nullptr;
  }

  void bind(const Lane& l) {
    list->SetPipelineState(pipes[l.shader].Get());
    list->SetComputeRootConstantBufferView(0, l.constants->GetGPUVirtualAddress());
    const Surroundings* e = l.env ? &envs[l.env] : nullptr;
    ID3D12Resource* views[] = {l.tree.Get(), l.parts.Get(), l.materials.Get(), l.lights.Get(), e ? e->light.Get() : none.Get(), e ? e->alias.Get() : none.Get()};
    for (UINT v = 0; v < 6; v++) list->SetComputeRootShaderResourceView(2 + v, views[v]->GetGPUVirtualAddress());
    list->SetComputeRootUnorderedAccessView(8, l.sums->GetGPUVirtualAddress());
    list->SetComputeRootUnorderedAccessView(9, (l.guides ? l.guides : none)->GetGPUVirtualAddress());
  }

  /** Traces for `ms`, a slice at a time, leaving the card free for `free` of the time between slices. */
  void trace(const Json& req, JsonOut& res) {
    if (!lanes[0].on) throw std::runtime_error("There is no scene to trace.");
    const auto start = Clock::now();
    const double ms = req.number("ms", 60), slice = std::max(1.0, req.number("slice", 12)), free = std::clamp(req.number("rest", 0), 0.0, 0.9);
    const uint32_t target = (uint32_t)std::max(1.0, req.number("samples", 1));
    for (auto& l : lanes) if (l.on) warm(l.shader);
    ID3D12DescriptorHeap* heaps[] = {heap.Get()};
    double busy = 0, longest = 0;
    while (next(target) && msSince(start) < ms) {
      struct Piece { Lane* l; uint32_t from, rows; };
      vector<Piece> pieces;
      list->SetComputeRootSignature(root.Get());
      list->SetDescriptorHeaps(1, heaps);
      const auto table = heap->GetGPUDescriptorHandleForHeapStart();
      list->SetComputeRootDescriptorTable(10, table);
      list->SetComputeRootDescriptorTable(11, {table.ptr + (UINT64)PICTURES * step});
      double planned = 0;
      const Lane* bound = nullptr;
      while (pieces.size() < TIMES) {
        Lane* l = next(target);
        if (!l) break;
        // As many rows as should fit, by what they took last time. Rows never drawn go a few at a time, alone.
        uint32_t to = l->row;
        double guess = 0;
        bool known = true;
        while (to < l->lastRow) {
          const double c = l->cost[to / BAND];
          if (c <= 0) { known = false; break; }
          if (planned + guess + c > slice && (to > l->row || !pieces.empty())) break;
          guess += c;
          to = std::min(l->lastRow, to + BAND);
        }
        if (!known) {
          if (to == l->row) { if (!pieces.empty()) break; to = std::min(l->lastRow, l->row + BAND * (l->samples || l->row > l->firstRow ? 4 : 2)); guess = slice; }
        }
        if (to == l->row) break;
        if (bound != l) { bind(*l); bound = l; }
        const uint32_t at[4] = {l->samples, l->firstColumn, l->row, 0};
        list->SetComputeRoot32BitConstants(1, 4, at, 0);
        const UINT i = (UINT)pieces.size();
        list->EndQuery(clock.Get(), D3D12_QUERY_TYPE_TIMESTAMP, i * 2);
        list->Dispatch((l->lastColumn - l->firstColumn + 7) / 8, (to - l->row + 7) / 8, 1);
        barrier();
        list->EndQuery(clock.Get(), D3D12_QUERY_TYPE_TIMESTAMP, i * 2 + 1);
        pieces.push_back({l, l->row, to - l->row});
        planned += guess;
        l->row = to;
        if (l->row >= l->lastRow) { l->row = l->firstRow; l->samples++; }
        if (planned >= slice) break;
      }
      if (pieces.empty()) break;
      list->ResolveQueryData(clock.Get(), D3D12_QUERY_TYPE_TIMESTAMP, 0, (UINT)pieces.size() * 2, ticks.Get(), 0);
      go();
      UINT64* q;
      D3D12_RANGE all{0, pieces.size() * 16}, nothing{0, 0};
      ok(ticks->Map(0, &all, (void**)&q), "memory");
      double took = 0;
      for (size_t i = 0; i < pieces.size(); i++) {
        const double t = std::max(1e-4, double(q[i * 2 + 1] - q[i * 2]) / tickRate * 1000);
        took += t;
        const Piece& p = pieces[i];
        const uint32_t bands = (p.rows + BAND - 1) / BAND;
        for (uint32_t b = 0; b < bands; b++) {
          double& c = p.l->cost[p.from / BAND + b];
          // Dearer counts at once, cheaper only half: a slice that runs over is worse than one that stops short.
          c = c > 0 ? std::max(t / bands, (c + t / bands) / 2) : t / bands;
        }
      }
      ticks->Unmap(0, &nothing);
      busy += took;
      longest = std::max(longest, took);
      if (free > 0 && next(target)) wait(took * free / (1 - free));
    }
    res.set("samples", (double)lanes[0].samples).set("shadow", (double)lanes[1].samples).set("plain", (double)lanes[2].samples)
        .set("done", next(target) == nullptr).set("busy", busy).set("longest", longest).set("ms", msSince(start));
  }

  void wait(double ms) {
    LARGE_INTEGER t;
    t.QuadPart = -(LONGLONG)(ms * 10000);
    if (rest && SetWaitableTimer(rest, &t, 0, nullptr, nullptr, FALSE)) WaitForSingleObject(rest, INFINITE);
    else Sleep((DWORD)std::ceil(ms));
  }

  /** A lane's light (0), or the colour (1) or normals (2) the denoiser is told, averaged on the card and packed into half floats. The work is only put on the list. */
  Buffer pack(Lane& l, int what) {
    if (!readPipe) readPipe = pipe(L"read.cso", readRoot);
    const uint32_t pixels = l.w * l.h, n = what ? std::min(l.samples, l.guideSamples) : l.samples;
    Buffer packed = buffer((UINT64)pixels * 8, D3D12_HEAP_TYPE_DEFAULT, true), back = buffer((UINT64)pixels * 8, D3D12_HEAP_TYPE_READBACK);
    ID3D12Resource* from = what ? l.guides.Get() : l.sums.Get();
    struct { uint32_t pixels, stride, offset; float share; } at{pixels, what ? 2u : 1u, what == 2 ? 1u : 0u, 1.f / std::max(1u, n)};
    list->SetComputeRootSignature(readRoot.Get());
    list->SetPipelineState(readPipe.Get());
    list->SetComputeRoot32BitConstants(0, 4, &at, 0);
    list->SetComputeRootShaderResourceView(1, from->GetGPUVirtualAddress());
    list->SetComputeRootUnorderedAccessView(2, packed->GetGPUVirtualAddress());
    const uint32_t groups = (pixels + 63) / 64;
    list->Dispatch(std::min(groups, 32768u), (groups + 32767) / 32768, 1);
    change(packed.Get(), D3D12_RESOURCE_STATE_UNORDERED_ACCESS, D3D12_RESOURCE_STATE_COPY_SOURCE);
    list->CopyBufferRegion(back.Get(), 0, packed.Get(), 0, (UINT64)pixels * 8);
    passing.push_back(packed);
    return back;
  }

  /**
   * The picture so far, or what the denoiser is told, as half floats: rows
   * from the bottom up. "clean": the picture with its grain taken out here,
   * which saves the way there and back; "cover" also smooths its coverage.
   */
  void read(const Json& req, JsonOut& res, vector<char>& out, const Cleaner& clean) {
    Lane& l = lanes[laneOf(req)];
    const std::string what = req.text("what", "light");
    const bool wash = what == "clean";
    if (!l.on || (what != "light" && !wash && !l.guides)) throw std::runtime_error("There is no such picture.");
    const size_t pixels = (size_t)l.w * l.h;
    const bool aux = wash && l.guides;
    Buffer light = pack(l, what == "color" ? 1 : what == "normal" ? 2 : 0), color, normal;
    if (aux) {
      color = pack(l, 1);
      normal = pack(l, 2);
    }
    go();
    char* p;
    if (!wash) {
      ok(light->Map(0, nullptr, (void**)&p), "memory");
      out.assign(p, p + pixels * 8);
      light->Unmap(0, nullptr);
    } else {
      const auto start = Clock::now();
      const auto fetch = [&](Buffer& b, Image& to) {
        to.w = (int)l.w; to.h = (int)l.h;
        to.px.resize(pixels * 4);
        ok(b->Map(0, nullptr, (void**)&p), "memory");
        halfToFloat((const uint16_t*)p, to.px.data(), pixels * 4);
        b->Unmap(0, nullptr);
      };
      DenoiseInput in;
      fetch(light, in.color);
      if (aux) {
        fetch(color, in.albedo);
        fetch(normal, in.normal);
        unpackNormals(in.normal, in.albedo);
      }
      clampFireflies(in.color);
      Image done;
      const bool trained = clean(in, done);
      if (req.flag("cover")) {
        for (size_t i = 0; i < pixels; i++) {
          float* c = &in.color.px[i * 4];
          c[0] = c[1] = c[2] = std::min(1.f, std::max(0.f, c[3]));
        }
        in.hdr = false;
        Image smooth;
        clean(in, smooth);
        for (size_t i = 0; i < pixels; i++) done.px[i * 4 + 3] = std::min(1.f, std::max(0.f, smooth.px[i * 4]));
      }
      out.resize(pixels * 8);
      DirectX::PackedVector::XMConvertFloatToHalfStream((DirectX::PackedVector::HALF*)out.data(), 2, done.px.data(), 4, pixels * 4);
      res.set("engine", trained ? "oidn" : "built-in").set("clean_ms", msSince(start));
    }
    res.set("width", (double)l.w).set("height", (double)l.h).set("samples", (double)l.samples);
  }
};

Tracer tracer;

}  // namespace

bool tracerOp(const std::string& op, const Json& req, const std::vector<char>& payload, JsonOut& res, std::vector<char>& out, std::string& error, const Cleaner& clean) {
  const auto start = Clock::now();
  try {
    if (op == "rt_free") {
      if (tracer.dev) tracer.close();
      return true;
    }
    const bool there = tracer.look();
    if (op == "rt_info") {
      res.set("available", there).set("card", tracer.name).set("why", there ? std::string() : tracer.why);
      if (there && req.has("warm")) tracer.warm((uint32_t)req.number("warm") & 7);
      if (there) res.set("mb", tracer.held() / 1048576.0).set("meshes", (double)tracer.meshes.size()).set("pictures", (double)tracer.pictures.size());
      return true;
    }
    if (!there) throw std::runtime_error("This computer can't ray trace in the native core: " + tracer.why + ".");
    if (op == "rt_mesh") tracer.addMesh(req, payload);
    else if (op == "rt_picture") tracer.addPicture(req, payload);
    else if (op == "rt_env") tracer.addEnv(req, payload);
    else if (op == "rt_scene") tracer.setScene(req, payload, res);
    else if (op == "rt_drop") tracer.lanes[tracer.laneOf(req)] = Lane{};
    else if (op == "rt_restart") { for (auto& l : tracer.lanes) if (l.on) l.restart(); }
    else if (op == "rt_trace") tracer.trace(req, res);
    else if (op == "rt_read") tracer.read(req, res, out, clean);
    else throw std::runtime_error("Unknown operation \"" + op + "\".");
    if (op != "rt_trace") res.set("ms", msSince(start));
    return true;
  } catch (const std::exception& e) {
    error = e.what();
    // Whatever was half done is let go: the app sends it again.
    try { tracer.close(); } catch (...) {}
    return false;
  }
}
