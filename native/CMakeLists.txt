# The native core: a separate program that sxpaint runs for heavy work
# (denoising, later ray tracing, physics and volumes), so a crash here never
# takes the document with it. Built by scripts/build-native.mjs.
cmake_minimum_required(VERSION 3.20)
project(sxcore CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if (MSVC)
  add_compile_options(/O2 /W3 /EHsc /utf-8 /permissive-)
  # One static runtime: the exe runs without a Visual C++ redistributable.
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()

add_executable(sxcore src/main.cpp src/denoise.cpp src/oidn.cpp src/embree.cpp src/rays.cpp src/tracer.cpp)
target_link_libraries(sxcore PRIVATE d3d12 dxgi)
# Embree's headers only: the DLL is loaded at run time (src/embree.cpp), so the
# core builds and runs without it.
if (EXISTS ${CMAKE_SOURCE_DIR}/third_party/embree/include/embree4/rtcore.h)
  target_include_directories(sxcore PRIVATE ${CMAKE_SOURCE_DIR}/third_party/embree/include)
endif()

# Jolt Physics (MIT, source in third_party/jolt): soft bodies and cloth. Built
# in as a static library when the source is there; the core runs without it.
set(JOLT_ROOT ${CMAKE_SOURCE_DIR}/third_party/jolt)
if (EXISTS ${JOLT_ROOT}/Jolt/Jolt.cmake)
  set(PHYSICS_REPO_ROOT ${JOLT_ROOT})
  # What Jolt's own Build/CMakeLists.txt would set: no GPU compute, debug
  # renderer, profiler or object streams; the instruction sets every x64 CPU
  # of the last ten years has.
  set(JPH_USE_DX12 OFF)
  set(JPH_USE_VK OFF)
  set(JPH_USE_MTL OFF)
  set(JPH_USE_CPU_COMPUTE OFF)
  set(DEBUG_RENDERER_IN_DEBUG_AND_RELEASE OFF)
  set(PROFILER_IN_DEBUG_AND_RELEASE OFF)
  set(ENABLE_OBJECT_STREAM OFF)
  set(USE_SSE4_1 ON)
  set(USE_SSE4_2 ON)
  set(USE_AVX ON)
  set(USE_AVX2 ON)
  set(USE_LZCNT ON)
  set(USE_TZCNT ON)
  set(USE_F16C ON)
  set(USE_FMADD ON)
  set(INTERPROCEDURAL_OPTIMIZATION OFF)
  include(${JOLT_ROOT}/Jolt/Jolt.cmake)
  target_link_libraries(sxcore PRIVATE Jolt)
  target_compile_definitions(sxcore PRIVATE SXCORE_JOLT=1)
  target_sources(sxcore PRIVATE src/softbody.cpp)
else()
  target_sources(sxcore PRIVATE src/softbody-none.cpp)
endif()
# Jolt.cmake asks for C++17; the core itself is C++20.
set_target_properties(sxcore PROPERTIES CXX_STANDARD 20)
