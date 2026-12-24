// Averages what trace.hlsl has gathered and packs it into half floats for the app.
cbuffer Step : register(b0) { uint pixels, stride, offset; float share; };
StructuredBuffer<float4> sums : register(t0);
RWStructuredBuffer<uint2> halves : register(u0);

[RootSignature("RootConstants(num32BitConstants=4, b0), SRV(t0), UAV(u0)")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID, uint3 group : SV_GroupID, uint at : SV_GroupIndex) {
  uint i = (group.y * 32768u + group.x) * 64u + at;
  if (i >= pixels) return;
  float4 c = min(sums[i * stride + offset] * share, 65000.0);
  halves[i] = uint2(f32tof16(c.r) | (f32tof16(c.g) << 16), f32tof16(c.b) | (f32tof16(c.a) << 16));
}
