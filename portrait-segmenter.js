/**
 * Portrait Segmentation Engine for DSLR Portrait Mode.
 * Uses MediaPipe Selfie Segmentation (lazy-loaded & cached for offline reuse),
 * with a clean zero-error fallback saliency/portrait depth mask when offline
 * before initial model cache or running on synthetic mock scenes.
 */

const MEDIAPIPE_CDN_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/';

export class PortraitSegmenter {
  constructor() {
    this._segmenter = null;
    this._loadingPromise = null;
    this._available = null;
  }

  async _ensureMediaPipe() {
    if (this._available === false) return null;
    if (this._segmenter) return this._segmenter;
    if (this._loadingPromise) return this._loadingPromise;

    this._loadingPromise = (async () => {
      try {
        if (!window.SelfieSegmentation) {
          await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = `${MEDIAPIPE_CDN_BASE}selfie_segmentation.js`;
            script.crossOrigin = 'anonymous';
            const timer = setTimeout(() => reject(new Error('MediaPipe load timeout')), 4500);
            script.onload = () => {
              clearTimeout(timer);
              resolve();
            };
            script.onerror = () => {
              clearTimeout(timer);
              reject(new Error('MediaPipe script unavailable'));
            };
            document.head.appendChild(script);
          });
        }

        if (!window.SelfieSegmentation) {
          this._available = false;
          return null;
        }

        const seg = new window.SelfieSegmentation({
          locateFile: (file) => `${MEDIAPIPE_CDN_BASE}${file}`,
        });
        seg.setOptions({ modelSelection: 1 });

        this._segmenter = seg;
        this._available = true;
        return seg;
      } catch {
        this._available = false;
        return null;
      }
    })();

    return this._loadingPromise;
  }

  preload() {
    this._ensureMediaPipe().catch(() => {});
  }

  /**
   * Generates a grayscale/RGBA foreground mask canvas (foreground=255, background=0)
   * matching the target aspect ratio at lightweight resolution (max 256px) to save RAM.
   * Never stalls shutter capture waiting for CDN downloads: uses instant local mask if
   * MediaPipe is not already warm.
   *
   * @param {ImageBitmap} refBitmap
   * @param {{ preferFallback?: boolean }} options
   * @returns {Promise<{ maskCanvas: HTMLCanvasElement, source: 'mediapipe' | 'fallback' }>}
   */
  async segment(refBitmap, options = {}) {
    const maxMaskDim = 256;
    const scale = Math.min(1, maxMaskDim / Math.max(refBitmap.width, refBitmap.height));
    const mw = Math.max(64, Math.round(refBitmap.width * scale));
    const mh = Math.max(64, Math.round(refBitmap.height * scale));

    const inputCanvas = document.createElement('canvas');
    inputCanvas.width = mw;
    inputCanvas.height = mh;
    const inputCtx = inputCanvas.getContext('2d');
    inputCtx.drawImage(refBitmap, 0, 0, mw, mh);

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = mw;
    maskCanvas.height = mh;
    const maskCtx = maskCanvas.getContext('2d');

    if (!options.preferFallback && this._segmenter) {
      try {
        const results = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('MediaPipe inference timeout')), 2200);
          this._segmenter.onResults((res) => {
            clearTimeout(timer);
            resolve(res);
          });
          this._segmenter.send({ image: inputCanvas }).catch((err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

        if (results?.segmentationMask) {
          maskCtx.filter = 'blur(2px)';
          maskCtx.drawImage(results.segmentationMask, 0, 0, mw, mh);
          maskCtx.filter = 'none';
          inputCanvas.width = 0;
          inputCanvas.height = 0;
          return { maskCanvas, source: 'mediapipe' };
        }
      } catch {
        // Fall through cleanly to instant local portrait mask
      }
    } else if (!options.preferFallback) {
      // Warm MediaPipe in background for next shot without blocking current capture
      this.preload();
    }

    // Offline / Fallback portrait mask: combines central subject silhouette + skin-hue & edge saliency
    this._buildFallbackMask(inputCtx, maskCtx, mw, mh);
    inputCanvas.width = 0;
    inputCanvas.height = 0;
    return { maskCanvas, source: 'fallback' };
  }

  _buildFallbackMask(inputCtx, maskCtx, w, h) {
    const imgData = inputCtx.getImageData(0, 0, w, h);
    const outData = maskCtx.createImageData(w, h);
    const src = imgData.data;
    const dst = outData.data;

    // Portrait center-head/torso prior + skin/foreground saliency
    const cx = w * 0.5;
    const headCy = h * 0.42;
    const bodyCy = h * 0.82;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = src[i] / 255;
        const g = src[i + 1] / 255;
        const b = src[i + 2] / 255;

        // Head ellipse
        const hx = (x - cx) / (w * 0.19);
        const hy = (y - headCy) / (h * 0.22);
        const dHead = Math.hypot(hx, hy);

        // Torso ellipse
        const bx = (x - cx) / (w * 0.30);
        const by = (y - bodyCy) / (h * 0.36);
        const dBody = Math.hypot(bx, by);

        const geoDist = Math.min(dHead, dBody);
        let mask = 1.0 - Math.max(0, Math.min(1, (geoDist - 0.72) / 0.42));

        // Boost confidence on warm skin tones near subject zone
        const cb = -0.1687 * r - 0.3313 * g + 0.5 * b + 0.5;
        const cr = 0.5 * r - 0.4187 * g - 0.0813 * b + 0.5;
        const isSkin = cb > 0.36 && cb < 0.50 && cr > 0.53 && cr < 0.68;
        if (isSkin && geoDist < 1.35) {
          mask = Math.max(mask, 0.92);
        }

        const val = Math.round(Math.max(0, Math.min(1, mask)) * 255);
        dst[i] = val;
        dst[i + 1] = val;
        dst[i + 2] = val;
        dst[i + 3] = 255;
      }
    }

    // Feather edges smoothly
    const temp = document.createElement('canvas');
    temp.width = w;
    temp.height = h;
    temp.getContext('2d').putImageData(outData, 0, 0);
    maskCtx.clearRect(0, 0, w, h);
    maskCtx.filter = 'blur(4px)';
    maskCtx.drawImage(temp, 0, 0);
    maskCtx.filter = 'none';
    temp.width = 0;
    temp.height = 0;
  }
}
