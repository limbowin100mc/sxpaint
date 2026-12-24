// The built-in denoiser: an edge-avoiding a-trous wavelet filter (as in
// SVGF). Lighting is filtered apart from surface colour, so texture stays
// sharp, and the guides (normal, albedo, brightness) stop the blur at edges.
#include "denoise.h"
#include "threads.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <thread>

void halfToFloat(const uint16_t* src, float* dst, size_t n) {
  for (size_t i = 0; i < n; i++) {
    uint32_t h = src[i];
    uint32_t sign = (h & 0x8000u) << 16;
    uint32_t exp = (h >> 10) & 0x1f;
    uint32_t man = h & 0x3ff;
    uint32_t f;
    if (exp == 0) {
      if (man == 0) f = sign;
      else {
        // Subnormal: normalise.
        int e = -1;
        do { man <<= 1; e++; } while (!(man & 0x400));
        man &= 0x3ff;
        f = sign | ((127 - 15 - e) << 23) | (man << 13);
      }
    } else if (exp == 31) {
      f = sign | 0x7f800000u | (man << 13);
    } else {
      f = sign | ((exp + 127 - 15) << 23) | (man << 13);
    }
    std::memcpy(&dst[i], &f, 4);
  }
}

template <class F>
static void parallelRows(int h, F fn) {
  int n = std::min(threadCount(), 32);
  std::vector<std::thread> pool;
  int chunk = (h + n - 1) / n;
  for (int t = 0; t < n; t++) {
    int y0 = t * chunk, y1 = std::min(h, y0 + chunk);
    if (y0 >= y1) break;
    pool.emplace_back([=] { for (int y = y0; y < y1; y++) fn(y); });
  }
  for (auto& th : pool) th.join();
}

static inline float lum(const float* p) { return 0.2126f * p[0] + 0.7152f * p[1] + 0.0722f * p[2]; }

void clampFireflies(Image& img) {
  const int w = img.w, h = img.h;
  std::vector<float>& a = img.px;
  // Fireflies: a pixel far brighter than everything around it is a rare
  // light path the samples haven't averaged out. Pull it down to its
  // neighbourhood (a few deviations above the mean), keeping its hue.
  {
    std::vector<float> src = a;
    parallelRows(h, [&](int y) {
      for (int x = 0; x < w; x++) {
        float s = 0, s2 = 0;
        int k = 0;
        for (int dy = -2; dy <= 2; dy++)
          for (int dx = -2; dx <= 2; dx++) {
            if (!dx && !dy) continue;
            int xx = std::clamp(x + dx, 0, w - 1), yy = std::clamp(y + dy, 0, h - 1);
            float l = lum(&src[((size_t)yy * w + xx) * 4]);
            s += l;
            s2 += l * l;
            k++;
          }
        const float m = s / k, sd = std::sqrt(std::max(0.f, s2 / k - m * m));
        const float cap = m + 3.f * sd + 0.02f;
        float* p = &a[((size_t)y * w + x) * 4];
        const float l = lum(p);
        if (l > cap && l > 0) for (int c = 0; c < 3; c++) p[c] *= cap / l;
      }
    });
  }

}

void denoiseBuiltIn(const DenoiseInput& in, Image& out, int iterations) {
  const int w = in.color.w, h = in.color.h;
  const size_t n = (size_t)w * h;
  const bool aux = in.albedo.px.size() == n * 4 && in.normal.px.size() == n * 4;
  out.w = w;
  out.h = h;
  out.px.assign(n * 4, 0.f);

  // Lighting alone: colour divided by the surface colour where there is one.
  std::vector<float> a(n * 4), b(n * 4), var(n), var2(n);
  for (size_t i = 0; i < n; i++) {
    for (int c = 0; c < 3; c++) {
      float v = in.color.px[i * 4 + c];
      if (!std::isfinite(v)) v = 0;
      if (aux) v /= std::max(in.albedo.px[i * 4 + c], 0.02f);
      a[i * 4 + c] = v;
    }
    a[i * 4 + 3] = in.color.px[i * 4 + 3];
  }

  // How noisy each pixel is: brightness variance over its 3x3 neighbourhood.
  parallelRows(h, [&](int y) {
    for (int x = 0; x < w; x++) {
      float s = 0, s2 = 0;
      int k = 0;
      for (int dy = -1; dy <= 1; dy++)
        for (int dx = -1; dx <= 1; dx++) {
          int xx = std::clamp(x + dx, 0, w - 1), yy = std::clamp(y + dy, 0, h - 1);
          float l = lum(&a[((size_t)yy * w + xx) * 4]);
          s += l;
          s2 += l * l;
          k++;
        }
      float m = s / k;
      var[(size_t)y * w + x] = std::max(0.f, s2 / k - m * m);
    }
  });

  static const float K[3] = {3.f / 8.f, 1.f / 4.f, 1.f / 16.f};
  const float sigmaL = 4.f, sigmaA = 0.12f, sigmaAlpha = 0.08f;
  const float normalPow = 64.f;

  for (int it = 0; it < iterations; it++) {
    const int step = 1 << it;
    parallelRows(h, [&](int y) {
      for (int x = 0; x < w; x++) {
        const size_t p = (size_t)y * w + x;
        const float* cp = &a[p * 4];
        const float lp = lum(cp);
        // Variance seen through a small blur is steadier than one pixel's.
        float vblur = 0, vw = 0;
        for (int dy = -1; dy <= 1; dy++)
          for (int dx = -1; dx <= 1; dx++) {
            int xx = std::clamp(x + dx, 0, w - 1), yy = std::clamp(y + dy, 0, h - 1);
            float k = (dx == 0 ? 0.5f : 0.25f) * (dy == 0 ? 0.5f : 0.25f);
            vblur += k * var[(size_t)yy * w + xx];
            vw += k;
          }
        const float lDen = sigmaL * std::sqrt(std::max(vblur / vw, 0.f)) + 1e-4f;
        float sum[4] = {0, 0, 0, 0}, wsum = 0, vsum = 0;
        for (int j = -2; j <= 2; j++) {
          int yy = y + j * step;
          if (yy < 0 || yy >= h) continue;
          for (int i = -2; i <= 2; i++) {
            int xx = x + i * step;
            if (xx < 0 || xx >= w) continue;
            const size_t q = (size_t)yy * w + xx;
            const float* cq = &a[q * 4];
            float wgt = K[std::abs(i)] * K[std::abs(j)];
            if (q != p) {
              wgt *= std::exp(-std::abs(lp - lum(cq)) / lDen);
              float da = cq[3] - cp[3];
              wgt *= std::exp(-(da * da) / (sigmaAlpha * sigmaAlpha));
              if (aux) {
                const float* np = &in.normal.px[p * 4];
                const float* nq = &in.normal.px[q * 4];
                float d = np[0] * nq[0] + np[1] * nq[1] + np[2] * nq[2];
                wgt *= std::pow(std::max(0.f, d), normalPow);
                const float* ap = &in.albedo.px[p * 4];
                const float* aq = &in.albedo.px[q * 4];
                float dr = ap[0] - aq[0], dg = ap[1] - aq[1], db = ap[2] - aq[2];
                wgt *= std::exp(-(dr * dr + dg * dg + db * db) / (sigmaA * sigmaA));
              }
            }
            for (int c = 0; c < 4; c++) sum[c] += wgt * cq[c];
            wsum += wgt;
            vsum += wgt * wgt * var[q];
          }
        }
        float* o = &b[p * 4];
        for (int c = 0; c < 4; c++) o[c] = sum[c] / wsum;
        var2[p] = vsum / (wsum * wsum);
      }
    });
    std::swap(a, b);
    std::swap(var, var2);
  }

  for (size_t i = 0; i < n; i++) {
    for (int c = 0; c < 3; c++) {
      float v = a[i * 4 + c];
      if (aux) v *= std::max(in.albedo.px[i * 4 + c], 0.02f);
      out.px[i * 4 + c] = v;
    }
    out.px[i * 4 + 3] = a[i * 4 + 3];
  }
}

void unpackNormals(Image& normal, const Image& albedo) {
  const size_t n = normal.px.size() / 4;
  for (size_t i = 0; i < n; i++) {
    float* q = &normal.px[i * 4];
    if (albedo.px[i * 4 + 3] <= 0.f) {
      q[0] = q[1] = q[2] = 0.f;
      continue;
    }
    float x = q[0] * 2 - 1, y = q[1] * 2 - 1, z = q[2] * 2 - 1;
    const float l = std::sqrt(x * x + y * y + z * z);
    if (l > 1e-6f) { x /= l; y /= l; z /= l; }
    q[0] = x; q[1] = y; q[2] = z;
  }
}
