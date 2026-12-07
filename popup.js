(() => {
  'use strict';

  const DEFAULT_SETTINGS = {
    pitch: 0,
    speed: 1.0,
    formantPreserve: false,
    tonalityPreserve: true,
    volume: 100
  };

  const els = {
    statusBadge: document.getElementById('statusBadge'),
    domainPill: document.getElementById('domainPill'),
    mediaCount: document.getElementById('mediaCount'),
    bannerNotice: document.getElementById('bannerNotice'),
    controlsContainer: document.getElementById('controlsContainer'),
    pitchSlider: document.getElementById('pitchSlider'),
    pitchValue: document.getElementById('pitchValue'),
    pitchMinusBtn: document.getElementById('pitchMinusBtn'),
    pitchZeroBtn: document.getElementById('pitchZeroBtn'),
    pitchPlusBtn: document.getElementById('pitchPlusBtn'),
    speedSlider: document.getElementById('speedSlider'),
    speedValue: document.getElementById('speedValue'),
    speedResetBtn: document.getElementById('speedResetBtn'),
    formantToggle: document.getElementById('formantToggle'),
    tonalityToggle: document.getElementById('tonalityToggle'),
    volumeSlider: document.getElementById('volumeSlider'),
    volumeValue: document.getElementById('volumeValue'),
    makeupHint: document.getElementById('makeupHint'),
    resetBtn: document.getElementById('resetBtn')
  };

  let activeTabId = null;
  let storageKey = null;
  let currentSettings = { ...DEFAULT_SETTINGS };
  let tabWasmError = null;
  let tabWasmReady = false;
  let tabMediaCount = 0;

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function roundStep(val, decimals) {
    const factor = Math.pow(10, decimals);
    return Math.round(val * factor) / factor;
  }

  function isDspActive(settings) {
    return Math.abs(settings.pitch) > 0.001 || Math.abs(settings.speed - 1.0) > 0.001;
  }

  function isAnyModified(settings) {
    return isDspActive(settings) || Math.abs(settings.volume - 100) > 0.5;
  }

  function sanitizeSettings(raw) {
    const s = raw || {};
    return {
      pitch: roundStep(clamp(Number.isFinite(Number(s.pitch)) ? Number(s.pitch) : 0, -12, 12), 1),
      speed: roundStep(clamp(Number.isFinite(Number(s.speed)) ? Number(s.speed) : 1.0, 0.5, 2.0), 2),
      formantPreserve: Boolean(s.formantPreserve),
      tonalityPreserve: s.tonalityPreserve !== false,
      volume: Math.round(clamp(Number.isFinite(Number(s.volume)) ? Number(s.volume) : 100, 0, 200))
    };
  }

  function showBanner(text, isError) {
    els.bannerNotice.textContent = text;
    els.bannerNotice.classList.remove('hidden', 'error');
    if (isError) {
      els.bannerNotice.classList.add('error');
    }
  }

  function hideBanner() {
    els.bannerNotice.classList.add('hidden');
  }

  function renderSettings(settings) {
    const pitchPrefix = settings.pitch > 0 ? '+' : '';
    els.pitchSlider.value = String(settings.pitch);
    els.pitchValue.textContent = `${pitchPrefix}${settings.pitch.toFixed(1)} st`;

    els.speedSlider.value = String(settings.speed);
    els.speedValue.textContent = `${settings.speed.toFixed(2)}\u00d7`;

    els.formantToggle.checked = settings.formantPreserve;
    els.tonalityToggle.checked = settings.tonalityPreserve;

    els.volumeSlider.value = String(settings.volume);
    els.volumeValue.textContent = `${settings.volume}%`;

    const dspActive = isDspActive(settings);
    els.makeupHint.classList.toggle('hidden', !dspActive);
    updateStatusBadge();
  }

  function updateStatusBadge() {
    els.statusBadge.classList.remove('badge-muted', 'badge-active', 'badge-warn', 'badge-error');

    if (tabWasmError) {
      els.statusBadge.textContent = 'Wasm Missing';
      els.statusBadge.classList.add('badge-error');
      return;
    }

    if (isAnyModified(currentSettings)) {
      els.statusBadge.textContent = tabWasmReady || tabMediaCount === 0 ? 'Active' : 'Loading';
      els.statusBadge.classList.add(tabWasmReady || tabMediaCount === 0 ? 'badge-active' : 'badge-warn');
      return;
    }

    els.statusBadge.textContent = 'Bypassed';
    els.statusBadge.classList.add('badge-muted');
  }

  async function saveAndSync() {
    if (!storageKey) return;

    await browser.storage.local.set({ [storageKey]: currentSettings });

    if (activeTabId !== null) {
      try {
        const res = await browser.tabs.sendMessage(activeTabId, {
          type: 'APPLY_SETTINGS',
          settings: currentSettings
        });
        if (res && res.wasmError) {
          tabWasmError = res.wasmError;
          showBanner(`Wasm error: ${res.wasmError}. Compile dsp/stretch.wasm with build.sh.`, true);
        } else if (res && res.wasmReady) {
          tabWasmError = null;
          tabWasmReady = true;
          hideBanner();
        }
      } catch (_) {
        // Content script may not be injected yet (e.g. tab still loading or restricted page).
      }
    }

    await refreshTabStatus();
  }

  async function refreshTabStatus() {
    if (activeTabId === null) return;
    try {
      const status = await browser.tabs.sendMessage(activeTabId, { type: 'GET_STATUS' });
      if (!status) return;
      tabMediaCount = status.mediaCount || 0;
      tabWasmReady = Boolean(status.wasmReady);
      tabWasmError = status.wasmError || null;

      const label = tabMediaCount === 1 ? '1 media' : `${tabMediaCount} media`;
      els.mediaCount.textContent = label;

      if (tabWasmError) {
        showBanner(`DSP Wasm failed to load: ${tabWasmError}`, true);
      } else {
        hideBanner();
      }
    } catch (_) {
      els.mediaCount.textContent = 'no page hook';
    }
    updateStatusBadge();
  }

  function disableControls(reason) {
    els.controlsContainer.classList.add('disabled');
    els.resetBtn.disabled = true;
    els.statusBadge.textContent = 'Unavailable';
    els.statusBadge.className = 'badge badge-warn';
    showBanner(reason, false);
  }

  function bindEvents() {
    els.pitchSlider.addEventListener('input', () => {
      currentSettings.pitch = roundStep(parseFloat(els.pitchSlider.value), 1);
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.pitchMinusBtn.addEventListener('click', () => {
      currentSettings.pitch = roundStep(clamp(currentSettings.pitch - 1, -12, 12), 1);
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.pitchZeroBtn.addEventListener('click', () => {
      currentSettings.pitch = 0;
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.pitchPlusBtn.addEventListener('click', () => {
      currentSettings.pitch = roundStep(clamp(currentSettings.pitch + 1, -12, 12), 1);
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.speedSlider.addEventListener('input', () => {
      currentSettings.speed = roundStep(parseFloat(els.speedSlider.value), 2);
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.speedResetBtn.addEventListener('click', () => {
      currentSettings.speed = 1.0;
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.formantToggle.addEventListener('change', () => {
      currentSettings.formantPreserve = els.formantToggle.checked;
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.tonalityToggle.addEventListener('change', () => {
      currentSettings.tonalityPreserve = els.tonalityToggle.checked;
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.volumeSlider.addEventListener('input', () => {
      currentSettings.volume = Math.round(parseFloat(els.volumeSlider.value));
      renderSettings(currentSettings);
      saveAndSync();
    });

    els.resetBtn.addEventListener('click', async () => {
      currentSettings = { ...DEFAULT_SETTINGS };
      renderSettings(currentSettings);
      if (storageKey) {
        await browser.storage.local.remove(storageKey);
      }
      if (activeTabId !== null) {
        try {
          await browser.tabs.sendMessage(activeTabId, { type: 'RESET' });
        } catch (_) {
          // Ignore if content script is unreachable.
        }
      }
      await refreshTabStatus();
    });
  }

  async function init() {
    bindEvents();

    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || !tab.url) {
      els.domainPill.textContent = 'unavailable';
      disableControls('Cannot inspect the active tab URL.');
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(tab.url);
    } catch (_) {
      els.domainPill.textContent = 'invalid url';
      disableControls('This page cannot be modified.');
      return;
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      els.domainPill.textContent = parsedUrl.protocol.replace(':', '');
      disableControls('Extension only runs on http/https pages.');
      return;
    }

    activeTabId = tab.id;
    const hostname = parsedUrl.hostname || 'local';
    storageKey = `domain:${hostname}`;
    els.domainPill.textContent = hostname;
    els.domainPill.title = hostname;

    const stored = await browser.storage.local.get(storageKey);
    if (stored && stored[storageKey]) {
      currentSettings = sanitizeSettings(stored[storageKey]);
    }

    renderSettings(currentSettings);
    await refreshTabStatus();
  }

  init();
})();
