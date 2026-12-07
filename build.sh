#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v em++ >/dev/null 2>&1; then
  echo "Error: 'em++' (Emscripten C++ compiler) was not found on PATH." >&2
  echo "Install and activate emsdk first:" >&2
  echo "  git clone https://github.com/emscripten-core/emsdk.git" >&2
  echo "  cd emsdk && ./emsdk install latest && ./emsdk activate latest" >&2
  echo "  source ./emsdk_env.sh" >&2
  exit 1
fi

THIRD_PARTY_DIR="cpp/third_party"
STRETCH_DIR="$THIRD_PARTY_DIR/signalsmith-stretch"
LINEAR_DIR="$THIRD_PARTY_DIR/signalsmith-linear"

mkdir -p "$THIRD_PARTY_DIR" dsp

if [ ! -f "$STRETCH_DIR/signalsmith-stretch.h" ]; then
  echo "Cloning Signalsmith-Audio/signalsmith-stretch..."
  git clone --depth 1 https://github.com/Signalsmith-Audio/signalsmith-stretch.git "$STRETCH_DIR"
fi

if [ ! -f "$LINEAR_DIR/stft.h" ]; then
  echo "Cloning Signalsmith-Audio/linear..."
  git clone --depth 1 https://github.com/Signalsmith-Audio/linear.git "$LINEAR_DIR"
fi

echo "Compiling dsp/stretch.wasm (standalone Wasm, no JS glue, CSP-safe)..."

em++ cpp/wrapper.cpp \
  -o dsp/stretch.wasm \
  -std=c++17 \
  -O3 \
  -flto \
  -msimd128 \
  -fno-exceptions \
  -fno-rtti \
  -DNDEBUG \
  -Icpp/third_party \
  -Icpp/third_party/signalsmith-stretch \
  -s STANDALONE_WASM=1 \
  -s INITIAL_MEMORY=16777216 \
  -s ALLOW_MEMORY_GROWTH=0 \
  -s STACK_SIZE=524288 \
  -s EXPORTED_FUNCTIONS='["_stretch_create","_stretch_destroy","_stretch_reset","_stretch_set_params","_stretch_get_input_ptr","_stretch_get_output_ptr","_stretch_process","_stretch_get_latency"]' \
  -Wl,--no-entry

WASM_BYTES=$(wc -c < dsp/stretch.wasm | tr -d '[:space:]')
echo "Build complete: dsp/stretch.wasm (${WASM_BYTES} bytes)"
