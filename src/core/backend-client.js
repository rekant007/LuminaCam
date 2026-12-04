/**
 * Client for Lumina Python Imaging Engine Backend (GET /health, POST /process-burst).
 * Persists user-configured HTTPS backend URL (e.g. Cloudflare/ngrok tunnel or Render/Railway)
 * and falls back cleanly when offline or unreachable.
 */

const STORAGE_URL_KEY = 'lumina_backend_url';
const STORAGE_MODE_KEY = 'lumina_engine_mode';

export function getDefaultBackendUrl() {
  const params = new URLSearchParams(window.location.search);
  const queryBackend = params.get('backend');
  if (queryBackend) {
    const clean = queryBackend.replace(/\/+$/, '');
    localStorage.setItem(STORAGE_URL_KEY, clean);
    return clean;
  }
  const saved = localStorage.getItem(STORAGE_URL_KEY);
  if (saved !== null) return saved;
  if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
    return 'http://127.0.0.1:8000';
  }
  return '';
}

export function setStoredBackendUrl(url) {
  const clean = (url || '').trim().replace(/\/+$/, '');
  localStorage.setItem(STORAGE_URL_KEY, clean);
  return clean;
}

export function getStoredEngineMode() {
  return localStorage.getItem(STORAGE_MODE_KEY) || 'auto'; // 'auto' | 'local'
}

export function setStoredEngineMode(mode) {
  const val = mode === 'local' ? 'local' : 'auto';
  localStorage.setItem(STORAGE_MODE_KEY, val);
  return val;
}

export async function checkBackendHealth(baseUrl, timeoutMs = 1800) {
  const clean = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return { online: false, reason: 'No backend URL configured' };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${clean}/health`, {
      method: 'GET',
      mode: 'cors',
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok) return { online: false, reason: `HTTP ${res.status}` };
    const data = await res.json().catch(() => ({}));
    return { online: data?.status === 'ready', data };
  } catch (err) {
    return { online: false, reason: err.name === 'AbortError' ? 'Timeout' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

export async function processBurstRemote(baseUrl, bitmaps, timeoutMs = 15000) {
  const clean = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) throw new Error('Backend URL is empty.');

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  const form = new FormData();

  try {
    for (let i = 0; i < bitmaps.length; i++) {
      const bmp = bitmaps[i];
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      ctx.drawImage(bmp, 0, 0);
      const jpegBlob = await new Promise((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92)
      );
      form.append('files', jpegBlob, `frame_${i}.jpg`);
    }
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const t0 = performance.now();
    const res = await fetch(`${clean}/process-burst`, {
      method: 'POST',
      mode: 'cors',
      body: form,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Backend HTTP ${res.status}: ${detail.slice(0, 120)}`);
    }

    const blob = await res.blob();
    const roundTripMs = Math.round((performance.now() - t0) * 10) / 10;

    const serverTotal = parseFloat(res.headers.get('X-Processing-Time-Ms') || '');
    const alignMs = parseFloat(res.headers.get('X-Align-Ms') || '0');
    const mergeMs = parseFloat(res.headers.get('X-Merge-Ms') || '0');
    const tonemapMs = parseFloat(res.headers.get('X-Tonemap-Ms') || '0');
    const sharpenMs = parseFloat(res.headers.get('X-Sharpen-Ms') || '0');
    const framesUsed = parseInt(res.headers.get('X-Frames-Used') || String(bitmaps.length), 10);
    const alignMethods = res.headers.get('X-Align-Methods') || '';

    const processingLog = [
      { engine: 'Py-Align (ORB/ECC)', ms: alignMs },
      { engine: 'Py-Stack/Denoise', ms: mergeMs },
      { engine: 'Py-LAB ToneMap', ms: tonemapMs },
      { engine: 'Py-Sharpen', ms: sharpenMs },
    ];

    return {
      afterBlob: blob,
      totalMs: Number.isFinite(serverTotal) ? serverTotal : roundTripMs,
      roundTripMs,
      framesUsed,
      alignMethods,
      processingLog,
    };
  } finally {
    clearTimeout(timer);
  }
}
