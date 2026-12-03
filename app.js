import { CameraEngine } from './capture-engine.js';
import { alignFrames } from './aligner.js';
import { WebGLProcessor, LiveViewfinderGL } from './webgl-processor.js';
import { PortraitSegmenter } from './portrait-segmenter.js';

const SHUTTER_CIRCUMFERENCE = 238.76;
const RETICLE_CIRCUMFERENCE = 213.6;

const state = {
  mode: 'hdr',
  profile: 'pixel',
  zoom: 1.0,
  screenFlash: false,
  bokehStrength: 0.75,
  liveSplit: false,
  liveSplitPos: 0.5,
  hudVisible: false,
  busy: false,
  proValues: {
    ev: 0,
    focus: 0.5,
    wb: 5500,
  },
  hwCaps: null,
  sensorInfo: null,
  lastCapture: null,
  lastGpuMs: null,
  splitPct: 50,
  deferredInstallPrompt: null,
  previewRaf: null,
  fpsFrames: 0,
  fpsLastTs: performance.now(),
  currentFps: 0,
};

const els = {
  preview: document.getElementById('preview'),
  liveCanvas: document.getElementById('live-canvas'),
  viewfinderFrame: document.getElementById('viewfinder-frame'),
  btnLiveSplit: document.getElementById('btn-live-split'),
  liveSplitTags: document.getElementById('live-split-tags'),
  liveSplitHandle: document.getElementById('live-split-handle'),
  btnHudToggle: document.getElementById('btn-hud-toggle'),
  testHud: document.getElementById('test-hud'),
  hudFps: document.getElementById('hud-fps'),
  hudGpu: document.getElementById('hud-gpu'),
  hudRes: document.getElementById('hud-res'),
  hudHeap: document.getElementById('hud-heap'),
  btnScreenFlash: document.getElementById('btn-screen-flash'),
  flashLabel: document.getElementById('flash-label'),
  screenFlash: document.getElementById('screen-flash'),
  btnMockToggle: document.getElementById('btn-mock-toggle'),
  mockLabel: document.getElementById('mock-label'),
  btnInstall: document.getElementById('btn-install'),
  focusReticle: document.getElementById('focus-reticle'),
  reticleProgress: document.getElementById('reticle-progress'),
  statusToast: document.getElementById('status-toast'),
  zoomBtns: [...document.querySelectorAll('.zoom-btn')],
  profileBtns: [...document.querySelectorAll('.profile-btn')],
  portraitBar: document.getElementById('portrait-bar'),
  sliderBokeh: document.getElementById('slider-bokeh'),
  valBokeh: document.getElementById('val-bokeh'),
  proDrawer: document.getElementById('pro-drawer'),
  proEv: document.getElementById('pro-ev'),
  proFocus: document.getElementById('pro-focus'),
  proWb: document.getElementById('pro-wb'),
  valEv: document.getElementById('val-ev'),
  valFocus: document.getElementById('val-focus'),
  valWb: document.getElementById('val-wb'),
  badgeEv: document.getElementById('badge-ev'),
  badgeFocus: document.getElementById('badge-focus'),
  badgeWb: document.getElementById('badge-wb'),
  modeBtns: [...document.querySelectorAll('.mode-btn')],
  btnShutter: document.getElementById('btn-shutter'),
  shutterRingProgress: document.getElementById('shutter-ring-progress'),
  btnFlipCamera: document.getElementById('btn-flip-camera'),
  btnLastShot: document.getElementById('btn-last-shot'),
  lastThumb: document.getElementById('last-thumb'),
  thumbEmpty: document.getElementById('thumb-empty'),
  compareModal: document.getElementById('compare-modal'),
  btnRetake: document.getElementById('btn-retake'),
  compareTelemetry: document.getElementById('compare-telemetry'),
  splitContainer: document.getElementById('split-container'),
  imgBefore: document.getElementById('img-before'),
  imgAfter: document.getElementById('img-after'),
  beforeClip: document.getElementById('before-clip'),
  splitHandle: document.getElementById('split-handle'),
  btnSaveProof: document.getElementById('btn-save-proof'),
  btnSaveFull: document.getElementById('btn-save-full'),
};

const camera = new CameraEngine(els.preview);
const segmenter = new PortraitSegmenter();
let processor = null;
let liveViewfinder = null;

function showToast(msg, durationMs = 2200) {
  els.statusToast.textContent = msg;
  els.statusToast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  if (durationMs > 0) {
    showToast._timer = setTimeout(() => {
      els.statusToast.classList.add('hidden');
    }, durationMs);
  }
}

function setProgressRings(fraction) {
  const f = Math.max(0, Math.min(1, fraction));
  els.shutterRingProgress.style.strokeDashoffset = String(SHUTTER_CIRCUMFERENCE * (1 - f));
  els.reticleProgress.style.strokeDashoffset = String(RETICLE_CIRCUMFERENCE * (1 - f));
}

function updateTestHud() {
  if (!state.hudVisible) return;
  els.hudFps.textContent = String(state.currentFps);
  els.hudGpu.textContent = state.lastGpuMs !== null ? `${state.lastGpuMs} ms` : '-- ms';
  if (state.sensorInfo) {
    els.hudRes.textContent = `${state.sensorInfo.sensorWidth}×${state.sensorInfo.sensorHeight}`;
  }
  const mem = performance?.memory;
  if (mem?.usedJSHeapSize) {
    const mb = (mem.usedJSHeapSize / (1024 * 1024)).toFixed(1);
    els.hudHeap.textContent = `${mb} MB`;
  } else {
    els.hudHeap.textContent = 'N/A';
  }
}

function needsWebGLPreview() {
  if (camera.isMock || state.liveSplit || state.zoom > 1.01 || state.profile !== 'pixel') {
    return true;
  }
  if (state.mode === 'pro') {
    const swEv = !state.hwCaps?.exposureCompensation?.supported && Math.abs(state.proValues.ev) > 0.05;
    const swWb =
      !state.hwCaps?.colorTemperature?.supported && Math.abs(state.proValues.wb - 5500) > 50;
    if (swEv || swWb) return true;
  }
  return false;
}

function startPreviewLoop() {
  if (state.previewRaf) cancelAnimationFrame(state.previewRaf);
  let lastRenderTs = 0;

  const tick = (now) => {
    state.previewRaf = requestAnimationFrame(tick);

    // Pause viewfinder rendering completely when modal is open, capturing, or tab hidden
    const modalOpen = !els.compareModal.classList.contains('hidden');
    if (document.hidden || modalOpen || state.busy) {
      return;
    }

    const useWebGL = needsWebGLPreview();
    els.liveCanvas.classList.toggle('hidden', !useWebGL);

    // Throttle WebGL preview uploads to ~30fps to prevent 4GB RAM Android thermal/GPU lag
    if (useWebGL && now - lastRenderTs >= 32) {
      lastRenderTs = now;
      const src = camera.samplePreviewFrame(now);
      if (src && liveViewfinder) {
        const useSwEv = state.mode === 'pro' && !state.hwCaps?.exposureCompensation?.supported;
        const useSwWb = state.mode === 'pro' && !state.hwCaps?.colorTemperature?.supported;

        liveViewfinder.renderFrame(src, {
          zoom: state.zoom,
          profile: state.profile,
          splitEnabled: state.liveSplit,
          splitPos: state.liveSplitPos,
          evAdjust: useSwEv ? state.proValues.ev * 0.65 : 0,
          warmthAdjust: useSwWb ? (state.proValues.wb - 5500) / 2200 : 0,
        });
      }
    }

    state.fpsFrames++;
    const elapsed = now - state.fpsLastTs;
    if (elapsed >= 500) {
      state.currentFps = Math.round((state.fpsFrames * 1000) / elapsed);
      state.fpsFrames = 0;
      state.fpsLastTs = now;
      updateTestHud();
    }
  };

  state.previewRaf = requestAnimationFrame(tick);
}

function syncProCapabilities(info) {
  state.sensorInfo = info;
  state.hwCaps = info.capabilities;
  const caps = info.capabilities;

  const setupSlider = (input, badge, valEl, cap, format, fallbackTag) => {
    input.min = cap.min;
    input.max = cap.max;
    input.step = cap.step;
    input.value = cap.value;
    valEl.textContent = format(Number(cap.value));
    if (cap.supported && !info.isMock) {
      badge.textContent = 'HW';
      badge.classList.add('hw');
    } else {
      badge.textContent = fallbackTag;
      badge.classList.remove('hw');
    }
  };

  setupSlider(
    els.proEv,
    els.badgeEv,
    els.valEv,
    caps.exposureCompensation,
    (v) => (v >= 0 ? `+${v.toFixed(1)}` : v.toFixed(1)),
    'SW'
  );
  setupSlider(
    els.proFocus,
    els.badgeFocus,
    els.valFocus,
    caps.focusDistance,
    (v) => (caps.focusDistance.supported && !info.isMock ? v.toFixed(2) : 'Auto'),
    'AUTO'
  );
  setupSlider(
    els.proWb,
    els.badgeWb,
    els.valWb,
    caps.colorTemperature,
    (v) => `${Math.round(v)}K`,
    'SW'
  );

  state.proValues = {
    ev: Number(els.proEv.value),
    focus: Number(els.proFocus.value),
    wb: Number(els.proWb.value),
  };

  updateTestHud();
}

async function initCamera(preferMock = false) {
  if (preferMock) {
    const info = camera.enableMockMode();
    els.btnMockToggle.setAttribute('aria-pressed', 'true');
    els.mockLabel.textContent = 'Mock';
    syncProCapabilities(info);
    showToast('Mock Sensor Ready (640×480 preview)', 1800);
    return;
  }

  try {
    const info = await camera.start();
    els.btnMockToggle.setAttribute('aria-pressed', 'false');
    els.mockLabel.textContent = 'Live';
    syncProCapabilities(info);
    showToast(
      info.hasImageCapture
        ? `Sensor ${info.sensorWidth}×${info.sensorHeight} Ready`
        : 'Live View Ready (Canvas Fallback)',
      2000
    );
  } catch {
    await initCamera(true);
    showToast('No camera detected — Mock Sensor active', 2400);
  }
}

function setMode(mode) {
  state.mode = mode;
  for (const btn of els.modeBtns) {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  }
  els.btnScreenFlash.classList.toggle('hidden', mode !== 'night');
  els.portraitBar.classList.toggle('hidden', mode !== 'portrait');
  els.proDrawer.classList.toggle('hidden', mode !== 'pro');
  if (mode === 'portrait' && !camera.isMock && navigator.onLine) {
    segmenter.preload();
  }
}

function setProfile(profile) {
  state.profile = profile;
  for (const btn of els.profileBtns) {
    btn.classList.toggle('active', btn.dataset.profile === profile);
  }
}

function setZoom(zoomVal) {
  state.zoom = Math.max(1.0, Math.min(3.0, Number(zoomVal)));
  for (const btn of els.zoomBtns) {
    btn.classList.toggle('active', Number(btn.dataset.zoom) === state.zoom);
  }
}

function updateLiveSplit(fraction) {
  const f = Math.max(0.05, Math.min(0.95, fraction));
  state.liveSplitPos = f;
  const pct = Math.round(f * 100);
  els.liveSplitHandle.style.left = `${pct}%`;
  els.liveSplitHandle.setAttribute('aria-valuenow', String(pct));
}

function updateSplitSlider(pct) {
  const clamped = Math.max(0, Math.min(100, pct));
  state.splitPct = clamped;
  els.beforeClip.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
  els.splitHandle.style.left = `${clamped}%`;
  els.splitHandle.setAttribute('aria-valuenow', String(Math.round(clamped)));
}

function revokeLastUrls() {
  if (state.lastCapture) {
    URL.revokeObjectURL(state.lastCapture.beforeUrl);
    URL.revokeObjectURL(state.lastCapture.afterUrl);
  }
}

function openComparison(result) {
  revokeLastUrls();
  const beforeUrl = URL.createObjectURL(result.beforeBlob);
  const afterUrl = URL.createObjectURL(result.afterBlob);

  state.lastCapture = {
    ...result,
    beforeUrl,
    afterUrl,
  };

  els.imgBefore.src = beforeUrl;
  els.imgAfter.src = afterUrl;
  els.lastThumb.src = afterUrl;
  els.lastThumb.classList.remove('hidden');
  els.thumbEmpty.classList.add('hidden');
  els.btnLastShot.disabled = false;

  const zoomTag = result.zoom > 1 ? ` • ${result.zoom}x` : '';
  els.compareTelemetry.textContent = `${result.frameCount} frames • ${result.gpuMs}ms GPU${zoomTag} • ${result.width}×${result.height}`;
  updateSplitSlider(50);
  els.compareModal.classList.remove('hidden');
}

async function handleCapture() {
  if (state.busy || !processor) return;
  state.busy = true;
  els.btnShutter.disabled = true;
  els.btnShutter.classList.add('busy');
  els.focusReticle.classList.add('active');
  setProgressRings(0.05);

  let maskCanvas = null;

  try {
    if (state.mode === 'night' && state.screenFlash) {
      els.screenFlash.classList.add('active');
    }

    const burst = await camera.captureBurst({
      mode: state.mode,
      proValues: state.proValues,
      onProgress: ({ progress, label }) => {
        setProgressRings(progress);
        showToast(label, 0);
      },
    });

    els.screenFlash.classList.remove('active');

    showToast('Aligning burst (±15px)…', 0);
    setProgressRings(0.88);
    const alignmentResult = alignFrames(burst.bitmaps, { maxShift: 15 });

    let maskSource = null;
    if (state.mode === 'portrait') {
      showToast('Segmenting portrait…', 0);
      const refBmp = burst.bitmaps[alignmentResult.referenceIndex];
      const seg = await segmenter.segment(refBmp, { preferFallback: burst.isMock });
      maskCanvas = seg.maskCanvas;
      maskSource = seg.source;
    }

    showToast('Running WebGL2 pipeline…', 0);
    setProgressRings(0.96);

    const useSwEv = state.mode === 'pro' && !state.hwCaps?.exposureCompensation?.supported;
    const useSwWb = state.mode === 'pro' && !state.hwCaps?.colorTemperature?.supported;

    const processed = await processor.processBurst(burst.bitmaps, alignmentResult, {
      mode: state.mode,
      profile: state.profile,
      zoom: state.zoom,
      portraitMask: maskCanvas,
      blurStrength: state.bokehStrength,
      hardwareEvBracketed: burst.hardwareEvBracketed,
      evAdjust: useSwEv ? state.proValues.ev * 0.65 : 0,
      warmthAdjust: useSwWb ? (state.proValues.wb - 5500) / 2200 : 0,
      jpegQuality: 0.95,
    });

    state.lastGpuMs = processed.gpuMs;
    updateTestHud();

    setProgressRings(1);
    showToast(`Done in ${processed.gpuMs}ms`, 1800);

    openComparison({
      ...processed,
      frameCount: burst.bitmaps.length,
      mode: state.mode,
      profile: state.profile,
      zoom: state.zoom,
      maskSource,
      alignments: alignmentResult.alignments,
    });
  } catch (err) {
    console.error('Capture failed:', err);
    showToast(`Capture error: ${err.message}`, 3000);
  } finally {
    els.screenFlash.classList.remove('active');
    if (maskCanvas) {
      maskCanvas.width = 0;
      maskCanvas.height = 0;
    }
    state.busy = false;
    els.btnShutter.disabled = false;
    els.btnShutter.classList.remove('busy');
    els.focusReticle.classList.remove('active');
    setTimeout(() => setProgressRings(0), 250);
  }
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function saveFullResPhoto() {
  if (!state.lastCapture?.afterBlob) return;
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  triggerDownload(
    state.lastCapture.afterBlob,
    `luminacam-${state.lastCapture.mode}-${state.lastCapture.profile}-${ts}.jpg`
  );
  showToast('Saved full-res JPEG (0.95)', 2000);
}

async function saveSideBySideProof() {
  if (!state.lastCapture) return;
  const { beforeUrl, afterUrl, width, height, mode, profile, zoom, gpuMs, frameCount } =
    state.lastCapture;

  const loadImg = (src) =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });

  const [bImg, aImg] = await Promise.all([loadImg(beforeUrl), loadImg(afterUrl)]);
  const panelW = Math.min(width, 1440);
  const panelH = Math.round((panelW / width) * height);
  const headerH = Math.max(54, Math.round(panelH * 0.075));
  const gap = 8;

  const canvas = document.createElement('canvas');
  canvas.width = panelW * 2 + gap;
  canvas.height = panelH + headerH;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = '#f5f7fb';
  ctx.font = `700 ${Math.round(headerH * 0.4)}px system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(
    `LuminaCam ${mode.toUpperCase()} (${profile}) • ${zoom}x • ${frameCount} Frames • ${gpuMs}ms GPU`,
    18,
    headerH * 0.5
  );

  ctx.drawImage(bImg, 0, headerH, panelW, panelH);
  ctx.drawImage(aImg, panelW + gap, headerH, panelW, panelH);

  const drawPill = (x, y, text, color) => {
    ctx.font = `700 ${Math.max(18, Math.round(panelW * 0.024))}px system-ui, sans-serif`;
    const metrics = ctx.measureText(text);
    const pw = metrics.width + 26;
    const ph = Math.max(34, Math.round(panelW * 0.044));
    ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
    ctx.beginPath();
    ctx.roundRect(x, y, pw, ph, ph / 2);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.fillText(text, x + 13, y + ph / 2);
  };

  drawPill(16, headerH + 16, 'BEFORE • Raw Sensor', '#cbd5e1');
  drawPill(panelW + gap + 16, headerH + 16, 'AFTER • Flagship WebGL2', '#38bdf8');

  const proofBlob = await new Promise((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.94)
  );
  canvas.width = 0;
  canvas.height = 0;

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  triggerDownload(proofBlob, `luminacam-proof-${ts}.jpg`);
  showToast('Saved Side-by-Side Proof', 2000);
}

function bindEvents() {
  els.modeBtns.forEach((btn) => btn.addEventListener('click', () => setMode(btn.dataset.mode)));
  els.profileBtns.forEach((btn) =>
    btn.addEventListener('click', () => setProfile(btn.dataset.profile))
  );
  els.zoomBtns.forEach((btn) => btn.addEventListener('click', () => setZoom(btn.dataset.zoom)));

  els.btnLiveSplit.addEventListener('click', () => {
    state.liveSplit = !state.liveSplit;
    els.btnLiveSplit.setAttribute('aria-pressed', String(state.liveSplit));
    els.liveSplitTags.classList.toggle('hidden', !state.liveSplit);
    els.liveSplitHandle.classList.toggle('hidden', !state.liveSplit);
    updateLiveSplit(state.liveSplitPos);
  });

  els.btnHudToggle.addEventListener('click', () => {
    state.hudVisible = !state.hudVisible;
    els.btnHudToggle.setAttribute('aria-pressed', String(state.hudVisible));
    els.testHud.classList.toggle('hidden', !state.hudVisible);
    updateTestHud();
  });

  els.btnScreenFlash.addEventListener('click', () => {
    state.screenFlash = !state.screenFlash;
    els.btnScreenFlash.setAttribute('aria-pressed', String(state.screenFlash));
    els.flashLabel.textContent = state.screenFlash ? 'Flash On' : 'Flash Off';
  });

  els.btnMockToggle.addEventListener('click', () => {
    initCamera(!camera.isMock);
  });

  els.btnFlipCamera.addEventListener('click', () => {
    if (camera.isMock) {
      showToast('Switch to Live camera to flip lens', 1800);
      return;
    }
    camera.facingMode = camera.facingMode === 'environment' ? 'user' : 'environment';
    initCamera(false);
  });

  els.sliderBokeh.addEventListener('input', () => {
    state.bokehStrength = Number(els.sliderBokeh.value);
    const fStop = (4.2 - state.bokehStrength * 2.8).toFixed(1);
    els.valBokeh.textContent = `f/${fStop}`;
  });

  // Pro controls
  els.proEv.addEventListener('input', () => {
    const v = Number(els.proEv.value);
    state.proValues.ev = v;
    els.valEv.textContent = v >= 0 ? `+${v.toFixed(1)}` : v.toFixed(1);
    camera.applyProSetting('exposureCompensation', v);
  });

  els.proFocus.addEventListener('input', () => {
    const v = Number(els.proFocus.value);
    state.proValues.focus = v;
    els.valFocus.textContent =
      state.hwCaps?.focusDistance?.supported && !camera.isMock ? v.toFixed(2) : 'Auto';
    camera.applyProSetting('focusDistance', v);
  });

  els.proWb.addEventListener('input', () => {
    const v = Number(els.proWb.value);
    state.proValues.wb = v;
    els.valWb.textContent = `${Math.round(v)}K`;
    camera.applyProSetting('colorTemperature', v);
  });

  els.btnShutter.addEventListener('click', handleCapture);

  els.btnLastShot.addEventListener('click', () => {
    if (state.lastCapture) els.compareModal.classList.remove('hidden');
  });

  els.btnRetake.addEventListener('click', () => {
    els.compareModal.classList.add('hidden');
  });

  els.btnSaveFull.addEventListener('click', saveFullResPhoto);
  els.btnSaveProof.addEventListener('click', saveSideBySideProof);

  // Live Viewfinder Split Divider drag
  let draggingLive = false;
  const updateLiveFromPointer = (clientX) => {
    const rect = els.viewfinderFrame.getBoundingClientRect();
    if (!rect.width) return;
    updateLiveSplit((clientX - rect.left) / rect.width);
  };
  els.liveSplitHandle.addEventListener('pointerdown', (e) => {
    draggingLive = true;
    els.liveSplitHandle.setPointerCapture(e.pointerId);
    updateLiveFromPointer(e.clientX);
  });
  els.liveSplitHandle.addEventListener('pointermove', (e) => {
    if (draggingLive) updateLiveFromPointer(e.clientX);
  });
  const endLiveDrag = () => {
    draggingLive = false;
  };
  els.liveSplitHandle.addEventListener('pointerup', endLiveDrag);
  els.liveSplitHandle.addEventListener('pointercancel', endLiveDrag);

  // Post-Capture Comparison Split Divider drag
  let draggingPost = false;
  const updatePostFromPointer = (clientX) => {
    const rect = els.splitContainer.getBoundingClientRect();
    if (!rect.width) return;
    updateSplitSlider(((clientX - rect.left) / rect.width) * 100);
  };
  els.splitContainer.addEventListener('pointerdown', (e) => {
    draggingPost = true;
    els.splitContainer.setPointerCapture(e.pointerId);
    updatePostFromPointer(e.clientX);
  });
  els.splitContainer.addEventListener('pointermove', (e) => {
    if (draggingPost) updatePostFromPointer(e.clientX);
  });
  const endPostDrag = () => {
    draggingPost = false;
  };
  els.splitContainer.addEventListener('pointerup', endPostDrag);
  els.splitContainer.addEventListener('pointercancel', endPostDrag);

  els.splitHandle.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') updateSplitSlider(state.splitPct - 5);
    if (e.key === 'ArrowRight') updateSplitSlider(state.splitPct + 5);
  });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    els.btnInstall.classList.remove('hidden');
  });

  els.btnInstall.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice.catch(() => {});
    state.deferredInstallPrompt = null;
    els.btnInstall.classList.add('hidden');
  });

  window.addEventListener('beforeunload', () => {
    if (state.previewRaf) cancelAnimationFrame(state.previewRaf);
    revokeLastUrls();
    camera.stop();
    processor?.dispose();
    liveViewfinder?.dispose();
  });
}

async function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      document.documentElement.dataset.swRegistered = reg ? 'true' : 'false';
    } catch (err) {
      document.documentElement.dataset.swRegistered = 'false';
      console.warn('Service worker registration skipped:', err);
    }
  }
}

async function boot() {
  try {
    processor = new WebGLProcessor();
    liveViewfinder = new LiveViewfinderGL(els.liveCanvas);
    const verification = processor.verifyShaders();
    const linkedCount = verification.programs.filter((p) => p.linked).length;
    document.documentElement.dataset.shadersLinked = `${linkedCount}/${verification.programs.length}`;
  } catch (err) {
    document.documentElement.dataset.shadersLinked = 'error';
    showToast(err.message, 0);
    els.btnShutter.disabled = true;
    return;
  }

  window.__lumina = {
    verifyShaders: () => processor.verifyShaders(),
    triggerMockCapture: async (mode = state.mode) => {
      setMode(mode);
      if (!camera.isMock) await initCamera(true);
      await handleCapture();
      return state.lastCapture;
    },
  };

  bindEvents();
  registerServiceWorker();
  startPreviewLoop();

  const params = new URLSearchParams(window.location.search);
  await initCamera(params.get('mock') === '1');
}

boot();
