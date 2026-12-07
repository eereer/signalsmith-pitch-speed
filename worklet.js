'use strict';

/**
 * AudioWorkletProcessor wrapping the standalone Signalsmith Stretch Wasm module.
 *
 * Design rules for click-free real-time audio:
 *  - Never call fetch(), eval(), or new Function().
 *  - Pre-allocate all Wasm heap Float32Array views once during initialization.
 *  - Perform zero heap/object/array allocations inside process().
 */
class SignalsmithStretchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.channels = 2;
    this.blockSize = 128;
    this.ready = false;
    this.bypass = true;
    this.wasBypassed = true;

    this.exports = null;
    this.memory = null;
    this.handle = 0;

    // Pre-allocated Float32Array views into Wasm linear memory (one per channel).
    this.inViews = null;
    this.outViews = null;

    this.pendingParams = {
      semitones: 0,
      formantPreserve: false,
      tonalityPreserve: true,
      bypass: true
    };

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'INIT_WASM') {
        if (typeof msg.channels === 'number' && msg.channels >= 1 && msg.channels <= 8) {
          this.channels = msg.channels | 0;
        }
        if (msg.wasmBuffer instanceof ArrayBuffer) {
          this._initWasm(msg.wasmBuffer);
        } else {
          this.port.postMessage({
            type: 'ERROR',
            message: 'INIT_WASM received without a valid ArrayBuffer.'
          });
        }
      } else if (msg.type === 'SET_PARAMS') {
        this._applyParams(msg);
      } else if (msg.type === 'RESET_BUFFER') {
        if (this.ready && this.exports && this.handle) {
          this.exports.stretch_reset(this.handle);
        }
      }
    };
  }

  _buildImports(module) {
    let importedMemory = null;
    const wasiStubs = {
      proc_exit: () => {},
      fd_write: () => 52,
      fd_close: () => 0,
      fd_seek: () => 52,
      environ_sizes_get: () => 0,
      environ_get: () => 0,
      clock_time_get: () => 0,
      random_get: () => 0
    };

    const imports = {
      wasi_snapshot_preview1: wasiStubs,
      env: {}
    };

    // Dynamically stub any function/memory imports requested by this Emscripten build
    // so standalone Wasm never fails instantiation with a LinkError.
    const requiredImports = WebAssembly.Module.imports(module);
    for (let i = 0; i < requiredImports.length; i++) {
      const imp = requiredImports[i];
      if (!imports[imp.module]) {
        imports[imp.module] = {};
      }
      if (imp.kind === 'function' && typeof imports[imp.module][imp.name] !== 'function') {
        imports[imp.module][imp.name] = () => 0;
      } else if (imp.kind === 'memory' && !imports[imp.module][imp.name]) {
        importedMemory = new WebAssembly.Memory({ initial: 256, maximum: 256 });
        imports[imp.module][imp.name] = importedMemory;
      }
    }

    return { imports, importedMemory };
  }

  async _initWasm(wasmBuffer) {
    try {
      const module = await WebAssembly.compile(wasmBuffer);
      const { imports, importedMemory } = this._buildImports(module);
      const instance = await WebAssembly.instantiate(module, imports);
      const exports = instance.exports;

      if (typeof exports._initialize === 'function') {
        exports._initialize();
      }

      const memory = exports.memory || importedMemory;
      if (!memory) {
        throw new Error('Wasm module has no exported or imported linear memory.');
      }

      const handle = exports.stretch_create(this.channels, sampleRate, this.blockSize);
      if (!handle) {
        throw new Error('stretch_create returned null handle.');
      }

      const memBuf = memory.buffer;
      const inViews = new Array(this.channels);
      const outViews = new Array(this.channels);

      for (let c = 0; c < this.channels; c++) {
        const inPtr = exports.stretch_get_input_ptr(handle, c);
        const outPtr = exports.stretch_get_output_ptr(handle, c);
        if (!inPtr || !outPtr) {
          throw new Error('Failed to obtain Wasm channel buffer pointers.');
        }
        inViews[c] = new Float32Array(memBuf, inPtr, this.blockSize);
        outViews[c] = new Float32Array(memBuf, outPtr, this.blockSize);
      }

      this.exports = exports;
      this.memory = memory;
      this.handle = handle;
      this.inViews = inViews;
      this.outViews = outViews;
      this.ready = true;

      this._applyParams(this.pendingParams);

      const latencySamples =
        typeof exports.stretch_get_latency === 'function'
          ? exports.stretch_get_latency(handle)
          : 0;

      this.port.postMessage({
        type: 'READY',
        latencySamples
      });
    } catch (err) {
      this.ready = false;
      this.port.postMessage({
        type: 'ERROR',
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  _applyParams(msg) {
    const semitones = Number.isFinite(msg.semitones) ? msg.semitones : 0;
    const formantPreserve = Boolean(msg.formantPreserve);
    const tonalityPreserve = msg.tonalityPreserve !== false;
    const bypass = Boolean(msg.bypass);

    this.pendingParams.semitones = semitones;
    this.pendingParams.formantPreserve = formantPreserve;
    this.pendingParams.tonalityPreserve = tonalityPreserve;
    this.pendingParams.bypass = bypass;

    const prevBypass = this.bypass;
    this.bypass = bypass;

    if (!this.ready || !this.exports || !this.handle) {
      return;
    }

    if (prevBypass && !bypass) {
      this.exports.stretch_reset(this.handle);
      this.wasBypassed = false;
    }

    this.exports.stretch_set_params(
      this.handle,
      semitones,
      formantPreserve ? 1 : 0,
      tonalityPreserve ? 1 : 0
    );
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) {
      return true;
    }

    const input = inputs[0];
    const outChannels = output.length;
    const frames = output[0].length;

    if (!input || input.length === 0) {
      for (let c = 0; c < outChannels; c++) {
        output[c].fill(0);
      }
      return true;
    }

    const inChannels = input.length;

    // Passthrough mode when bypassing or before Wasm finishes initializing.
    if (!this.ready || this.bypass) {
      for (let c = 0; c < outChannels; c++) {
        const src = input[c < inChannels ? c : 0];
        const dst = output[c];
        if (src) {
          dst.set(src);
        } else {
          dst.fill(0);
        }
      }
      this.wasBypassed = true;
      return true;
    }

    if (this.wasBypassed) {
      this.exports.stretch_reset(this.handle);
      this.wasBypassed = false;
    }

    const channels = this.channels;
    const blockSize = this.blockSize;
    const inViews = this.inViews;
    const outViews = this.outViews;

    if (frames === blockSize) {
      // Standard 128-frame Web Audio render quantum: zero-allocation fast path.
      for (let c = 0; c < channels; c++) {
        const src = input[c < inChannels ? c : 0];
        const inView = inViews[c];
        if (src) {
          inView.set(src);
        } else {
          inView.fill(0);
        }
      }

      this.exports.stretch_process(this.handle, blockSize);

      for (let c = 0; c < outChannels; c++) {
        if (c < channels) {
          output[c].set(outViews[c]);
        } else {
          output[c].set(outViews[0]);
        }
      }
      return true;
    }

    // Fallback for non-128 frame quanta: chunked in-place loops with zero allocations.
    let offset = 0;
    while (offset < frames) {
      const remaining = frames - offset;
      const chunk = remaining < blockSize ? remaining : blockSize;

      for (let c = 0; c < channels; c++) {
        const src = input[c < inChannels ? c : 0];
        const inView = inViews[c];
        if (src) {
          for (let i = 0; i < chunk; i++) {
            inView[i] = src[offset + i];
          }
        } else {
          for (let i = 0; i < chunk; i++) {
            inView[i] = 0;
          }
        }
      }

      this.exports.stretch_process(this.handle, chunk);

      for (let c = 0; c < outChannels; c++) {
        const dst = output[c];
        const outView = outViews[c < channels ? c : 0];
        for (let i = 0; i < chunk; i++) {
          dst[offset + i] = outView[i];
        }
      }

      offset += chunk;
    }

    return true;
  }
}

registerProcessor('signalsmith-stretch-processor', SignalsmithStretchProcessor);
