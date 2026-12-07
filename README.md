# Signalsmith Pitch & Speed (Firefox WebExtension)

Low-latency, real-time pitch shifting and playback speed control for any `<video>` or `<audio>` element on the web, powered by [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch) (MIT) compiled to standalone WebAssembly (`dsp/stretch.wasm`).

> **Disclaimer:** This project was vibecoded for personal use, and I decided to just upload it as-is. There are no guarantees of ongoing maintenance, browser compatibility, or bug fixes—**use at your own risk**.

## Architecture Overview

- **Manifest V2 (`manifest.json`)**: Strict CSP (`script-src 'self'; object-src 'self'`) with zero `eval()` or `new Function()`.
- **Standalone Wasm (`cpp/wrapper.cpp` -> `dsp/stretch.wasm`)**:
  - Uses `SignalsmithStretch<float>` with `presetDefault(channels, sampleRate, true)` (`splitComputation = true` spreads STFT CPU load evenly across 128-frame Web Audio quanta).
  - Pre-allocates planar channel buffers inside `StretchEngine`; `stretch_process()` performs zero heap allocations.
  - Built with `-s STANDALONE_WASM=1 -s ALLOW_MEMORY_GROWTH=0 -Wl,--no-entry`, so Wasm linear memory never detaches and `Float32Array` views stay valid for the lifetime of the processor.
- **Zero-Allocation `AudioWorklet` (`worklet.js`)**:
  - Receives the Wasm binary from `content.js` via `port.postMessage()` (never calls `fetch()` inside `AudioWorkletGlobalScope`, which Firefox blocks).
  - Pre-allocates `Float32Array` views into Wasm linear memory during `_initWasm()`.
  - `process()` performs zero object/typed-array allocations to prevent GC audio clicks.
- **Content Script Pipeline (`content.js`)**:
  - Hooks `<video>` and `<audio>` elements via `AudioContext.createMediaElementSource()` (gracefully skips `InvalidStateError` if already hooked) and resumes `AudioContext` on user interaction.
  - Sets `el.playbackRate = speed` with `el.preservesPitch = false` (`mozPreservesPitch = false`), and compensates Signalsmith's transpose amount by `pitch - 12 * log2(speed)` so pitch and speed act independently.
  - Signal chain: `MediaElementSource -> AudioWorkletNode -> GainNode (1.15x makeup gain × volume%) -> DynamicsCompressorNode (brickwall limiter) -> Destination`.
- **Dark-Mode Popup (`popup.html`, `popup.css`, `popup.js`)**:
  - Pitch slider (`-12` to `+12` st, `0.1` step, `-1`/`0`/`+1` quick buttons), Speed slider (`0.50x` to `2.00x`), Formant & Tonality toggles, Volume Boost (`0%` to `200%`), and Reset button.
  - Persists settings per domain in `browser.storage.local` (`domain:<hostname>`) and syncs immediately via `browser.tabs.sendMessage`.

---

## Step 1: Compile `dsp/stretch.wasm`

### Prerequisites
Install **Git** and the **Emscripten SDK (`emsdk`)** (on Windows, run inside **WSL** or **Git Bash**):

```bash
git clone https://github.com/emscripten-core/emsdk.git
cd emsdk
./emsdk install latest
./emsdk activate latest
source ./emsdk_env.sh
```

### Build Command
From the root of this extension directory:

```bash
chmod +x build.sh
./build.sh
```

`build.sh` automatically shallow-clones `signalsmith-stretch` and `signalsmith-linear` into `cpp/third_party/` and compiles `dsp/stretch.wasm` with:

```bash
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
```

Confirm `dsp/stretch.wasm` exists before loading the extension in Firefox.

---

## Step 2: Load Temporarily in Firefox (`about:debugging`)

1. Open Firefox and navigate to `about:debugging`.
2. In the left sidebar, click **This Firefox**.
3. Click **Load Temporary Add-on...**.
4. Browse to this folder and select `manifest.json`.
5. Open any webpage with `<video>` or `<audio>` (e.g. a video stream or local HTML5 audio/video), click the **Signalsmith Pitch & Speed** toolbar icon, and adjust Pitch, Speed, Formants, Tonality, or Volume.

> **CORS Note:** Web Audio `createMediaElementSource()` requires cross-origin media elements to either be same-origin or served with CORS headers (`Access-Control-Allow-Origin` + `crossorigin="anonymous"`). Major sites like YouTube serve same-origin/CORS-enabled MSE streams, while some third-party embeds without CORS headers may silence output due to browser media security rules—clicking **Reset to Normal Playback** restores normal unhooked playback if needed.
