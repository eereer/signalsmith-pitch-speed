#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT_API EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT_API
#endif

#include "signalsmith-stretch.h"

namespace {

int clampInt(int value, int minVal, int maxVal) {
  return std::max(minVal, std::min(value, maxVal));
}

}  // namespace

/**
 * Owns a SignalsmithStretch instance and pre-allocated planar channel buffers
 * so stretch_process() never performs heap allocations on the audio thread.
 */
struct StretchEngine {
  signalsmith::stretch::SignalsmithStretch<float> stretch;
  int channels;
  float sampleRate;
  int maxBlockSize;

  std::vector<float> inputStorage;
  std::vector<float> outputStorage;
  std::vector<float*> inputPtrs;
  std::vector<float*> outputPtrs;

  float lastSemitones = 0.0f;
  int lastFormantPreserve = 0;
  int lastTonalityPreserve = 1;
  bool paramsInitialized = false;

  StretchEngine(int ch, float sr, int maxBlock)
      : stretch(12345L),
        channels(clampInt(ch > 0 ? ch : 2, 1, 8)),
        sampleRate(sr > 0.0f ? sr : 48000.0f),
        maxBlockSize(clampInt(maxBlock > 0 ? maxBlock : 128, 128, 4096)),
        inputStorage(static_cast<size_t>(channels) * static_cast<size_t>(maxBlockSize), 0.0f),
        outputStorage(static_cast<size_t>(channels) * static_cast<size_t>(maxBlockSize), 0.0f),
        inputPtrs(static_cast<size_t>(channels), nullptr),
        outputPtrs(static_cast<size_t>(channels), nullptr) {
    for (int c = 0; c < channels; ++c) {
      size_t offset = static_cast<size_t>(c) * static_cast<size_t>(maxBlockSize);
      inputPtrs[static_cast<size_t>(c)] = inputStorage.data() + offset;
      outputPtrs[static_cast<size_t>(c)] = outputStorage.data() + offset;
    }

    // splitComputation=true spreads STFT work across 128-frame Web Audio quanta
    // to minimize CPU spikes and prevent audio thread dropouts.
    stretch.presetDefault(channels, sampleRate, true);
    stretch.setFormantBase(0.0f);
    stretch.setTransposeSemitones(0.0f, 8000.0f / sampleRate);
    stretch.setFormantFactor(1.0f, false);
  }
};

extern "C" {

EXPORT_API StretchEngine* stretch_create(int channels, float sampleRate, int maxBlockSize) {
  return new StretchEngine(channels, sampleRate, maxBlockSize);
}

EXPORT_API void stretch_destroy(StretchEngine* engine) {
  delete engine;
}

EXPORT_API void stretch_reset(StretchEngine* engine) {
  if (!engine) return;
  engine->stretch.reset();
  std::fill(engine->inputStorage.begin(), engine->inputStorage.end(), 0.0f);
  std::fill(engine->outputStorage.begin(), engine->outputStorage.end(), 0.0f);
}

EXPORT_API void stretch_set_params(
    StretchEngine* engine,
    float semitones,
    int formantPreserve,
    int tonalityPreserve) {
  if (!engine) return;

  int normalizedFormant = formantPreserve != 0 ? 1 : 0;
  int normalizedTonality = tonalityPreserve != 0 ? 1 : 0;

  if (engine->paramsInitialized &&
      std::fabs(semitones - engine->lastSemitones) < 1e-6f &&
      normalizedFormant == engine->lastFormantPreserve &&
      normalizedTonality == engine->lastTonalityPreserve) {
    return;
  }

  float tonalityLimit = normalizedTonality ? (8000.0f / engine->sampleRate) : 0.0f;
  engine->stretch.setTransposeSemitones(semitones, tonalityLimit);
  // Passing factor=1.0f with compensatePitch=true locks formants to the original pitch.
  engine->stretch.setFormantFactor(1.0f, normalizedFormant != 0);

  engine->lastSemitones = semitones;
  engine->lastFormantPreserve = normalizedFormant;
  engine->lastTonalityPreserve = normalizedTonality;
  engine->paramsInitialized = true;
}

EXPORT_API float* stretch_get_input_ptr(StretchEngine* engine, int channel) {
  if (!engine || channel < 0 || channel >= engine->channels) {
    return nullptr;
  }
  return engine->inputPtrs[static_cast<size_t>(channel)];
}

EXPORT_API float* stretch_get_output_ptr(StretchEngine* engine, int channel) {
  if (!engine || channel < 0 || channel >= engine->channels) {
    return nullptr;
  }
  return engine->outputPtrs[static_cast<size_t>(channel)];
}

EXPORT_API void stretch_process(StretchEngine* engine, int frames) {
  if (!engine || frames <= 0) return;

  // Web Audio render quanta are normally 128 frames (<= maxBlockSize).
  // Clamp defensively so we never read or write past pre-allocated channel storage.
  int safeFrames = std::min(frames, engine->maxBlockSize);
  engine->stretch.process(
      engine->inputPtrs.data(),
      safeFrames,
      engine->outputPtrs.data(),
      safeFrames);
}

EXPORT_API int stretch_get_latency(StretchEngine* engine) {
  if (!engine) return 0;
  return engine->stretch.inputLatency() + engine->stretch.outputLatency();
}

}  // extern "C"
