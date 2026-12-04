import { LuminaPipeline } from './core/pipeline.js';
import { LuminaRenderer } from './renderer/lumina-renderer.js';

const state = {
  profile: 'natural',
  busy: false,
  lastResult: null,
  splitPct: 50,
  deferredInstallPrompt: null,
};

const els = {
  preview: document.getElementById('preview'),
  mockCanvas: document.getElementById('mock-canvas'),
  btnMockToggle: document.getElementById('btn-mock-toggle'),
  mockLabel: document.getElementById('mock-label'),
  btnUpload: document.getElementById('btn-upload'),
  fileInput: document.getElementById('file-upload'),
  btnInstall: document.getElementById('btn-install'),
  deviceBadge: document.getElementById('device-badge'),
  statusToast: document.getElementById('status-toast'),
  profileBtns: [...document.querySelectorAll('.profile-btn')],
  btnShutter: document.getElementById('btn-shutter'),
  btnFlipCamera: document.getElementById('btn-flip-camera'),
  btnLastShot: document.getElementById('btn-last-shot'),
  lastThumb: document.getElementById('last-thumb'),
  thumbEmpty: document.getElementById('thumb-empty'),
  compareModal: document.getElementById('compare-modal'),
  btnRetake: document.getElementById('btn-retake'),
  compareSummary: document.getElementById('compare-summary'),
  validationReport: document.getElementById('validation-report'),
  splitContainer: document.getElementById('split-container'),
  imgBefore: document.getElementById('img-before'),
  imgAfter: document.getElementById('img-after'),
  beforeClip: document.getElementById('before-clip'),
  splitHandle: document.getElementById('split-handle'),
  btnSaveProof: document.getElementById('btn-save-proof'),
  btnSaveFull: document.getElementById('btn-save-full'),
};

const renderer = new LuminaRenderer();
let pipeline = null;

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

async function initCamera(preferMock = false) {
  const core = pipeline.core;
  const prof = pipeline.deviceProfile;

  if (preferMock) {
    const info = core.enableMockMode(els.mockCanvas);
    els.preview.classList.add('hidden');
    els.mockCanvas.classList.remove('hidden');
    els.btnMockToggle.setAttribute('aria-pressed', 'true');
    els.mockLabel.textContent = 'Mock';
    els.deviceBadge.textContent = `Mock ${info.width}×${info.height}`;
    showToast('Mock Sensor Ready', 1600);
    return;
  }

  try {
    els.mockCanvas.classList.add('hidden');
    els.preview.classList.remove('hidden');
    const info = await core.startCamera(core.facingMode, {
      maxWidth: prof.maxWidth,
      maxHeight: prof.maxHeight,
    });
    els.btnMockToggle.setAttribute('aria-pressed', 'false');
    els.mockLabel.textContent = 'Live';
    const ramTag = prof.deviceMemoryGb ? `${prof.deviceMemoryGb}GB • ` : '';
    els.deviceBadge.textContent = `${ramTag}${info.width}×${info.height}`;
    showToast('Live 60fps Viewfinder Ready', 1600);
  } catch {
    await initCamera(true);
    showToast('No camera detected — Mock Sensor active', 2200);
  }
}

function setProfile(profile) {
  state.profile = profile;
  for (const btn of els.profileBtns) {
    btn.classList.toggle('active', btn.dataset.profile === profile);
  }
}

function updateSplitSlider(pct) {
  const clamped = Math.max(0, Math.min(100, pct));
  state.splitPct = clamped;
  els.beforeClip.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
  els.splitHandle.style.left = `${clamped}%`;
  els.splitHandle.setAttribute('aria-valuenow', String(Math.round(clamped)));
}

function revokeLastUrls() {
  if (state.lastResult) {
    URL.revokeObjectURL(state.lastResult.beforeUrl);
    URL.revokeObjectURL(state.lastResult.afterUrl);
  }
}

function renderValidationReport(result) {
  const { metrics, processingLog, totalMs } = result;
  const sign = metrics.sharpnessDeltaPct >= 0 ? '+' : '';
  const enginePills = processingLog
    .map((e) => `<span class="engine-chip">${e.engine}: <strong>${e.ms}ms</strong></span>`)
    .join('');

  els.validationReport.innerHTML = `
    <div class="metrics-grid">
      <div class="metric-cell">
        <span>Edge Sharpness</span>
        <strong>${metrics.rawSharpness} → ${metrics.processedSharpness} (${sign}${metrics.sharpnessDeltaPct}%)</strong>
      </div>
      <div class="metric-cell">
        <span>Highlight Clip (&gt;250)</span>
        <strong>${metrics.rawHighlightClipPct}% → ${metrics.processedHighlightClipPct}%</strong>
      </div>
      <div class="metric-cell">
        <span>Shadow Clip (&lt;8)</span>
        <strong>${metrics.rawShadowClipPct}% → ${metrics.processedShadowClipPct}%</strong>
      </div>
      <div class="metric-cell">
        <span>Total Pipeline</span>
        <strong>${totalMs} ms</strong>
      </div>
    </div>
    <div class="engine-log" aria-label="Per-engine latency breakdown">
      ${enginePills}
    </div>
  `;
}

function openComparison(result) {
  revokeLastUrls();
  const beforeUrl = URL.createObjectURL(result.beforeBlob);
  const afterUrl = URL.createObjectURL(result.afterBlob);

  state.lastResult = {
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

  els.compareSummary.textContent = `${result.width}×${result.height} • ${result.totalMs}ms Total • DPR 1.0`;
  renderValidationReport(result);
  updateSplitSlider(50);
  els.compareModal.classList.remove('hidden');

  console.info('[LuminaPipeline] processingLog:', result.processingLog, 'metrics:', result.metrics);
}

async function runPipelineOnBitmap(rawBitmap) {
  if (state.busy || !pipeline) {
    rawBitmap?.close();
    return null;
  }
  state.busy = true;
  els.btnShutter.disabled = true;
  els.btnShutter.classList.add('busy');

  try {
    const { frame, outputCanvas } = await pipeline.process(rawBitmap, {
      profile: state.profile,
      onStage: (stage) => showToast(`Running ${stage}…`, 0),
    });

    const result = await renderer.validateAndExport(frame, outputCanvas, { jpegQuality: 0.95 });
    showToast(`Processed in ${result.totalMs}ms`, 1800);
    openComparison(result);
    return state.lastResult;
  } catch (err) {
    console.error('Lumina pipeline error:', err);
    showToast(`Pipeline error: ${err.message}`, 3000);
    try {
      rawBitmap?.close();
    } catch {
      // Ignore
    }
    return null;
  } finally {
    state.busy = false;
    els.btnShutter.disabled = false;
    els.btnShutter.classList.remove('busy');
  }
}

async function handleShutter() {
  if (state.busy || !pipeline) return;
  showToast('Capturing sensor frame…', 0);
  const bmp = await pipeline.core.captureBitmap({
    maxWidth: pipeline.deviceProfile.maxWidth,
    maxHeight: pipeline.deviceProfile.maxHeight,
  });
  return runPipelineOnBitmap(bmp);
}

async function handleFileUpload(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const bmp = await createImageBitmap(file);
  await runPipelineOnBitmap(bmp);
}

function bindEvents() {
  els.profileBtns.forEach((btn) =>
    btn.addEventListener('click', () => setProfile(btn.dataset.profile))
  );

  els.btnMockToggle.addEventListener('click', () => {
    initCamera(!pipeline.core.isMock);
  });

  els.btnFlipCamera.addEventListener('click', () => {
    if (pipeline.core.isMock) {
      showToast('Switch to Live camera to flip lens', 1600);
      return;
    }
    pipeline.core.facingMode =
      pipeline.core.facingMode === 'environment' ? 'user' : 'environment';
    initCamera(false);
  });

  els.btnUpload.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', handleFileUpload);

  els.btnShutter.addEventListener('click', handleShutter);

  els.btnLastShot.addEventListener('click', () => {
    if (state.lastResult) els.compareModal.classList.remove('hidden');
  });

  els.btnRetake.addEventListener('click', () => {
    els.compareModal.classList.add('hidden');
  });

  els.btnSaveFull.addEventListener('click', () => {
    renderer.saveFullResJpeg(state.lastResult, state.profile);
    showToast('Saved Full-Res JPEG (95%)', 1800);
  });

  els.btnSaveProof.addEventListener('click', async () => {
    await renderer.saveSideBySideProof(state.lastResult, state.profile);
    showToast('Saved Side-by-Side Proof', 1800);
  });

  // Interactive split-screen drag
  let dragging = false;
  const updateFromPointer = (clientX) => {
    const rect = els.splitContainer.getBoundingClientRect();
    if (!rect.width) return;
    updateSplitSlider(((clientX - rect.left) / rect.width) * 100);
  };
  els.splitContainer.addEventListener('pointerdown', (e) => {
    dragging = true;
    els.splitContainer.setPointerCapture(e.pointerId);
    updateFromPointer(e.clientX);
  });
  els.splitContainer.addEventListener('pointermove', (e) => {
    if (dragging) updateFromPointer(e.clientX);
  });
  const endDrag = () => {
    dragging = false;
  };
  els.splitContainer.addEventListener('pointerup', endDrag);
  els.splitContainer.addEventListener('pointercancel', endDrag);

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
    revokeLastUrls();
    pipeline?.dispose();
  });
}

async function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      document.documentElement.dataset.swRegistered = reg ? 'true' : 'false';
    } catch {
      document.documentElement.dataset.swRegistered = 'false';
    }
  }
}

async function boot() {
  try {
    pipeline = new LuminaPipeline(els.preview);
    const verification = pipeline.verifyEngines();
    const linked = verification.engines.filter((e) => e.linked).length;
    document.documentElement.dataset.shadersLinked = `${linked}/${verification.engines.length}`;
  } catch (err) {
    document.documentElement.dataset.shadersLinked = 'error';
    showToast(err.message, 0);
    els.btnShutter.disabled = true;
    return;
  }

  window.__lumina = {
    verifyEngines: () => pipeline.verifyEngines(),
    runMockCapture: async (profile = state.profile) => {
      setProfile(profile);
      if (!pipeline.core.isMock) await initCamera(true);
      return await handleShutter();
    },
  };

  bindEvents();
  registerServiceWorker();

  const params = new URLSearchParams(window.location.search);
  await initCamera(params.get('mock') === '1');
}

boot();
