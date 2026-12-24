// How many threads heavy work may use. The app sends it with every request
// (it depends on the power mode); without it the core uses all there are.
// Results never depend on it.
#pragma once

// Brackets around min and max: windows.h may have made macros of them.
#include <algorithm>
#include <thread>

inline int allThreads() { return (std::max)(1, (int)std::thread::hardware_concurrency()); }

inline int& threadLimit() {
  static int limit = 0;
  return limit;
}

/** 0 or less: as many as the computer has. */
inline void setThreads(int n) { threadLimit() = n <= 0 ? 0 : (std::min)(n, allThreads()); }

inline int threadCount() { return threadLimit() > 0 ? threadLimit() : allThreads(); }
