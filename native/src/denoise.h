#pragma once
#include <cstdint>
#include <string>
#include <vector>

/** A picture as linear RGBA floats, row by row from the top. */
struct Image {
  int w = 0, h = 0;
  std::vector<float> px;
};

struct DenoiseInput {
  Image color;
  /** Optional guides: surface colour and normal (in -1..1), same size as color. */
  Image albedo, normal;
  bool hdr = true;
};

/** Edge-aware wavelet denoise guided by albedo and normal: the fallback when OIDN isn't installed. */
void denoiseBuiltIn(const DenoiseInput& in, Image& out, int iterations);

/** Pulls pixels far brighter than their neighbourhood (fireflies) down to it, keeping their hue. Both denoisers run after it. */
void clampFireflies(Image& img);

/** Normals packed into 0..1 (as a normal pass draws them) to -1..1; none where the albedo pass is empty. */
void unpackNormals(Image& normal, const Image& albedo);

/** Halves to floats. */
void halfToFloat(const uint16_t* src, float* dst, size_t n);

/** Open Image Denoise, loaded from the oidn folder beside the core when it is there. */
struct Oidn {
  bool load(const std::wstring& dir);
  bool ready() const { return lib != nullptr; }
  /** Denoises with the RT filter. Returns false and sets `error` when OIDN fails. */
  bool run(const DenoiseInput& in, Image& out, std::string& error);
  /** Lets go of the filters kept for the next picture of the same size. */
  void forget();
  std::string device;
  std::string version;
  void* lib = nullptr;
};
