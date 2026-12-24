// sxpaint's own path tracer on the graphics card (DirectX 12 ray tracing). It
// keeps meshes, pictures and surroundings by the app's numbers, so a scene
// that changed a little sends only what changed.
#pragma once
#include <functional>
#include <string>
#include <vector>

#include "denoise.h"
#include "json.h"

/** Takes the grain out of a picture. False when the plain filter had to do it. */
using Cleaner = std::function<bool(const DenoiseInput&, Image&)>;

/** Runs an "rt_..." request. False with `error` set when it failed; the tracer can be asked again. */
bool tracerOp(const std::string& op, const Json& req, const std::vector<char>& payload, JsonOut& res, std::vector<char>& out, std::string& error, const Cleaner& clean);
