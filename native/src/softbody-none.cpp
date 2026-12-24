// Built without Jolt (native/third_party/jolt missing): no soft bodies.
#include "softbody.h"

bool joltAvailable() { return false; }
const char* joltVersion() { return ""; }
bool simulateSoftBody(const SoftBodyRequest&, SoftBodyResult&, std::string& error) {
  error = "The native core was built without Jolt.";
  return false;
}
