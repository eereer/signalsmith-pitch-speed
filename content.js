(() => {
  'use strict';

  if (window.__signalsmithPitchSpeedLoaded) {
    return;
  }
  window.__signalsmithPitchSpeedLoaded = true;

  const PROCESSOR_NAME = 'signalsmith-stretch-processor';
  const MAKEUP_GAIN = 1.15;

  const DEFAULT_SETTINGS = {
    pitch: 0,
    speed: 1.0,
    formantPreserve: false,
    tonalityPreserve: true,
    volume: 100
  };

  let currentSettings = { ...DEFAULT_SETTINGS };
  let audioCtx = null;
  let workletLoadPromise = null;
  let wasmBytes = null;
  let wasmFetchPromise = null;
  let wasmError = null;
  let wasmReadyCount = 0;

  // Track hooked media elements and elements that cannot be hooked (e.g. InvalidStateError).
  const mediaNodes = new WeakMap();
  const unhookableElements = new WeakSet();
  const trackedElements = new Set();

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function sanitizeSettings(raw) {
    const s = raw || {};
    return {
      pitch: clamp(Number.isFinite(Number(s.pitch)) ? Number(s.pitch) : 0, -12, 12),
      speed: clamp(Number.isFinite(Number(s.speed)) ? Number(s.speed) : 1.0, 0.5, 2.0),
      formantPreserve: Boolean(s.formantPreserve),
      tonalityPreserve: s.tonalityPreserve !== false,
      volume: clamp(Number.isFinite(Number(s.volume)) ? Number(s.volume) : 100, 0, 200)
    };
  }

  function isDspActive(settings) {
    return Math.abs(settings.pitch) > 0.001 || Math.abs(settings.speed - 1.0) > 0.001;
  }

  function isAnyModified(settings) {
    return isDspActive(settings) || Math.abs(settings.volume - 100) > 0.5;
  }

  function getDomainStorageKey() {
    const host = window.location && window.location.hostname ? window.location.hostname : 'local';
    return `domain:${host}`;
  }

  function ensureAudioContext() {
    if (!audioCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('Web Audio API is unavailable in this document.');
      }
      audioCtx = new AudioCtx({ latencyHint: 'interactive' });
    }
    return audioCtx;
  }

  function resumeAudioContext() {
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  }

  function toBase64Utf8(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  async function ensureWorkletLoaded() {
    const ctx = ensureAudioContext();
    if (!workletLoadPromise) {
      workletLoadPromise = (async () => {
        const workletUrl = browser.runtime.getURL('worklet.js');
        try {
          await ctx.audioWorklet.addModule(workletUrl);
        } catch (primaryErr) {
          // Fallback if a host page CSP interferes with moz-extension:// worklet URLs.
          const resp = await fetch(workletUrl);
          if (!resp.ok) {
            throw primaryErr;
          }
          const code = await resp.text();
          const dataUri = `data:application/javascript;base64,${toBase64Utf8(code)}`;
          try {
            await ctx.audioWorklet.addModule(dataUri);
          } catch (_) {
            const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
            try {
              await ctx.audioWorklet.addModule(blobUrl);
            } finally {
              URL.revokeObjectURL(blobUrl);
            }
          }
        }
      })().catch((err) => {
        workletLoadPromise = null;
        throw err;
      });
    }
    return workletLoadPromise;
  }

  async function ensureWasmBuffer() {
    if (wasmBytes) {
      return wasmBytes;
    }
    if (!wasmFetchPromise) {
      const wasmUrl = browser.runtime.getURL('dsp/stretch.wasm');
      wasmFetchPromise = fetch(wasmUrl)
        .then((response) => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status} while fetching dsp/stretch.wasm`);
          }
          return response.arrayBuffer();
        })
        .then((buffer) => {
          if (!buffer || buffer.byteLength < 8) {
            throw new Error('dsp/stretch.wasm is empty or invalid. Run build.sh first.');
          }
          wasmBytes = buffer;
          wasmError = null;
          return wasmBytes;
        })
        .catch((err) => {
          const msg = err && err.message ? err.message : String(err);
          const isAbort = (err && err.name === 'AbortError') || msg.toLowerCase().includes('aborted');
          wasmError = isAbort ? `${msg} (dsp/stretch.wasm missing — run build.sh)` : msg;
          wasmFetchPromise = null;
          throw err;
        });
    }
    return wasmFetchPromise;
  }

  function applyPlaybackRate(el, settings) {
    const active = isAnyModified(settings);
    try {
      if (active) {
        if ('preservesPitch' in el) el.preservesPitch = false;
        if ('mozPreservesPitch' in el) el.mozPreservesPitch = false;
        if (Math.abs(el.playbackRate - settings.speed) > 0.0005) {
          el.playbackRate = settings.speed;
        }
      } else {
        if (Math.abs(el.playbackRate - 1.0) > 0.0005) {
          el.playbackRate = 1.0;
        }
        if ('preservesPitch' in el) el.preservesPitch = true;
        if ('mozPreservesPitch' in el) el.mozPreservesPitch = true;
      }
    } catch (_) {
      // Ignore transient errors on detached or uninitialized media elements.
    }
  }

  function applyNodeSettings(entry, settings) {
    if (!entry || !audioCtx) return;

    const dspActive = isDspActive(settings);
    // Because preservesPitch=false shifts pitch by +12*log2(speed), subtract it
    // so Signalsmith controls pitch completely independently of playback speed.
    const speedPitchOffset = 12 * Math.log2(settings.speed);
    const effectiveSemitones = settings.pitch - speedPitchOffset;

    entry.workletNode.port.postMessage({
      type: 'SET_PARAMS',
      semitones: effectiveSemitones,
      formantPreserve: settings.formantPreserve,
      tonalityPreserve: settings.tonalityPreserve,
      bypass: !dspActive
    });

    const baseMakeup = dspActive ? MAKEUP_GAIN : 1.0;
    const targetGain = baseMakeup * (settings.volume / 100);
    entry.gainNode.gain.setTargetAtTime(targetGain, audioCtx.currentTime, 0.015);
  }

  async function hookMediaElement(el) {
    if (!el || mediaNodes.has(el) || unhookableElements.has(el)) {
      return;
    }

    try {
      const ctx = ensureAudioContext();
      await ensureWorkletLoaded();
      const wasmBuffer = await ensureWasmBuffer();

      // Re-check after async awaits.
      if (mediaNodes.has(el) || unhookableElements.has(el)) {
        return;
      }

      let source;
      try {
        source = ctx.createMediaElementSource(el);
      } catch (err) {
        if (err && err.name === 'InvalidStateError') {
          // Element already connected to another AudioContext/source node.
          unhookableElements.add(el);
          console.warn('[Signalsmith] Element already connected to Web Audio; skipping:', el);
          return;
        }
        throw err;
      }

      const workletNode = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers'
      });

      const gainNode = ctx.createGain();
      const initialDsp = isDspActive(currentSettings);
      gainNode.gain.value = (initialDsp ? MAKEUP_GAIN : 1.0) * (currentSettings.volume / 100);

      // End-of-chain brickwall-style limiter to prevent digital clipping.
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -1.0;
      limiter.knee.value = 3.0;
      limiter.ratio.value = 20.0;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.05;

      source.connect(workletNode);
      workletNode.connect(gainNode);
      gainNode.connect(limiter);
      limiter.connect(ctx.destination);

      const entry = {
        el,
        source,
        workletNode,
        gainNode,
        limiter,
        wasmReady: false
      };

      workletNode.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'READY') {
          if (!entry.wasmReady) {
            entry.wasmReady = true;
            wasmReadyCount++;
          }
          applyNodeSettings(entry, currentSettings);
        } else if (msg.type === 'ERROR') {
          wasmError = msg.message || 'Unknown Wasm initialization error.';
          console.error('[Signalsmith] AudioWorklet error:', wasmError);
        }
      };

      // Clone and transfer ArrayBuffer so each worklet instance receives ownership cleanly.
      const wasmCopy = wasmBuffer.slice(0);
      workletNode.port.postMessage(
        { type: 'INIT_WASM', wasmBuffer: wasmCopy, channels: 2 },
        [wasmCopy]
      );

      el.addEventListener('seeked', () => {
        workletNode.port.postMessage({ type: 'RESET_BUFFER' });
      });

      const onPlayOrMeta = () => {
        resumeAudioContext();
        applyPlaybackRate(el, currentSettings);
      };
      el.addEventListener('play', onPlayOrMeta);
      el.addEventListener('loadedmetadata', onPlayOrMeta);

      mediaNodes.set(el, entry);
      trackedElements.add(el);

      applyPlaybackRate(el, currentSettings);
      applyNodeSettings(entry, currentSettings);
    } catch (err) {
      console.warn('[Signalsmith] Unable to hook media element:', err);
    }
  }

  function pruneDisconnectedElements() {
    for (const el of trackedElements) {
      if (!el.isConnected) {
        trackedElements.delete(el);
      }
    }
  }

  function getAllMediaElements() {
    return Array.from(document.querySelectorAll('video, audio'));
  }

  async function syncAllMedia(settings) {
    currentSettings = sanitizeSettings(settings);
    pruneDisconnectedElements();

    const elements = getAllMediaElements();
    const shouldHook = isAnyModified(currentSettings);

    for (const el of elements) {
      if (shouldHook && !mediaNodes.has(el) && !unhookableElements.has(el)) {
        await hookMediaElement(el);
      }
      applyPlaybackRate(el, currentSettings);
      const entry = mediaNodes.get(el);
      if (entry) {
        applyNodeSettings(entry, currentSettings);
      }
    }
  }

  function resetAllMedia() {
    currentSettings = { ...DEFAULT_SETTINGS };
    pruneDisconnectedElements();

    const elements = getAllMediaElements();
    for (const el of elements) {
      applyPlaybackRate(el, currentSettings);
      const entry = mediaNodes.get(el);
      if (entry) {
        applyNodeSettings(entry, currentSettings);
      }
    }
  }

  function setupUserGestureResume() {
    const resumeHandler = () => {
      resumeAudioContext();
    };
    window.addEventListener('pointerdown', resumeHandler, { capture: true, passive: true });
    window.addEventListener('keydown', resumeHandler, { capture: true, passive: true });
    window.addEventListener('click', resumeHandler, { capture: true, passive: true });
  }

  function setupMutationObserver() {
    const target = document.documentElement || document.body;
    if (!target) return;

    const observer = new MutationObserver((mutations) => {
      if (!isAnyModified(currentSettings)) return;

      let foundMedia = false;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches('video, audio') || node.querySelector('video, audio')) {
            foundMedia = true;
            break;
          }
        }
        if (foundMedia) break;
      }

      if (foundMedia) {
        syncAllMedia(currentSettings);
      }
    });

    observer.observe(target, { childList: true, subtree: true });
  }

  browser.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'APPLY_SETTINGS') {
      resumeAudioContext();
      return syncAllMedia(message.settings).then(() => ({
        ok: true,
        wasmReady: Boolean(wasmBytes) && !wasmError,
        wasmError
      }));
    }

    if (message.type === 'RESET') {
      resetAllMedia();
      return Promise.resolve({ ok: true });
    }

    if (message.type === 'GET_STATUS') {
      if (window !== window.top) {
        return;
      }
      pruneDisconnectedElements();
      const elements = getAllMediaElements();
      let hookedCount = 0;
      for (const el of elements) {
        if (mediaNodes.has(el)) hookedCount++;
      }
      return Promise.resolve({
        mediaCount: elements.length,
        hookedCount,
        wasmReady: Boolean(wasmBytes) && wasmReadyCount > 0 && !wasmError,
        wasmFetched: Boolean(wasmBytes),
        wasmError,
        audioState: audioCtx ? audioCtx.state : 'uninitialized',
        settings: currentSettings
      });
    }
  });

  async function init() {
    setupUserGestureResume();
    setupMutationObserver();

    try {
      const key = getDomainStorageKey();
      const stored = await browser.storage.local.get(key);
      if (stored && stored[key]) {
        currentSettings = sanitizeSettings(stored[key]);
        if (isAnyModified(currentSettings)) {
          await syncAllMedia(currentSettings);
        }
      }
    } catch (_) {
      // Ignore storage read errors in restricted contexts.
    }
  }

  init();
})();
