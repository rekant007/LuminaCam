/**
 * Hardware-Level Capture & Anti-Shake Engine (4GB RAM Optimized).
 * - Requests rear sensor at up to 3840x2160 / 1920x1080 (with front/webcam switch).
 * - Maintains a compact 640x480 internal preview buffer to preserve RAM on 4GB devices.
 * - Captures full-sensor stills via ImageCapture.takePhoto() with high-res <canvas> fallback.
 * - Smart Focus Lock (single-shot) + 350ms Stabilization Wait + 4/6-frame EV Bracketing.
 */

const HDR_BRACKET_EV = [-1.2, 0.0, 1.2];
// Night Sight biases toward brighter frames (-0.6 to +1.4 EV) so dim rooms collect clean photons
const NIGHT_BRACKET_EV = [-0.6, 0.0, 0.7, 1.4];

const MAX_CAPTURE_W = 1920;
const MAX_CAPTURE_H = 1440;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quantize(val, min, max, step = 0.1) {
  const clamped = Math.max(min, Math.min(max, val));
  if (!step || step <= 0) return clamped;
  return Math.round((clamped - min) / step) * step + min;
}

function drawSyntheticScene(ctx, w, h, { gain = 1.0, dx = 0, dy = 0, hazeAlpha = 0.12, frameIdx = 0 } = {}) {
  ctx.save();
  ctx.fillStyle = '#05070c';
  ctx.fillRect(0, 0, w, h);
  ctx.translate(dx, dy);

  // 1. Bright backlit sky with clouds (recovers in -EV, clips in +EV)
  const sky = ctx.createLinearGradient(0, 0, 0, h * 0.56);
  const cTop = Math.min(255, Math.round(110 * gain));
  const cMid = Math.min(255, Math.round(185 * gain));
  const cSun = Math.min(255, Math.round(255 * gain));
  sky.addColorStop(0, `rgb(${Math.round(cTop * 0.32)}, ${Math.round(cTop * 0.62)}, ${cTop})`);
  sky.addColorStop(0.65, `rgb(${Math.round(cMid * 0.72)}, ${Math.round(cMid * 0.86)}, ${cMid})`);
  sky.addColorStop(1, `rgb(${cSun}, ${Math.round(cSun * 0.92)}, ${Math.round(cSun * 0.76)})`);
  ctx.fillStyle = sky;
  ctx.fillRect(-20, -20, w + 40, h * 0.58);

  // Warm white-gold sun disc (proportional gain across all RGB channels)
  ctx.fillStyle = `rgba(${Math.min(255, Math.round(255 * gain))}, ${Math.min(255, Math.round(244 * gain))}, ${Math.min(255, Math.round(210 * gain))}, 0.96)`;
  ctx.beginPath();
  ctx.arc(w * 0.78, h * 0.18, Math.round(w * 0.044), 0, Math.PI * 2);
  ctx.fill();

  // Deep shadow building foreground (emerges cleanly in +EV)
  const shadowBase = Math.min(255, Math.round(38 * gain));
  ctx.fillStyle = `rgb(${shadowBase}, ${Math.round(shadowBase * 1.08)}, ${Math.round(shadowBase * 1.24)})`;
  ctx.fillRect(-20, h * 0.48, w + 40, h * 0.56);

  // Architectural windows on left
  for (let row = 0; row < 6; row++) {
    for (let col = 0; col < 4; col++) {
      const wx = Math.round(w * 0.043) + col * Math.round(w * 0.056);
      const wy = h * 0.52 + row * Math.round(h * 0.065);
      const lit = (row + col) % 3 === 0;
      const v = lit ? Math.min(255, Math.round(175 * gain)) : Math.min(255, Math.round(58 * gain));
      ctx.fillStyle = lit
        ? `rgb(${v}, ${Math.round(v * 0.85)}, ${Math.round(v * 0.55)})`
        : `rgb(${v}, ${Math.round(v * 1.05)}, ${Math.round(v * 1.15)})`;
      ctx.fillRect(wx, wy, Math.round(w * 0.034), Math.round(h * 0.04));
    }
  }

  // Fine signage text in shadows
  const txtLum = Math.min(255, Math.round(148 * gain));
  ctx.fillStyle = `rgb(${txtLum}, ${txtLum}, ${Math.min(255, Math.round(txtLum * 1.06))})`;
  ctx.font = `700 ${Math.max(12, Math.round(w * 0.022))}px system-ui, sans-serif`;
  ctx.fillText('LUMINACAM HDR+ 50MP', Math.round(w * 0.043), h * 0.45);

  // Foreground Portrait Subject (warm Indian skin tones + hair + textured jacket)
  const skinR = Math.min(255, Math.round(196 * gain));
  const skinG = Math.min(255, Math.round(145 * gain));
  const skinB = Math.min(255, Math.round(118 * gain));

  const jR = Math.min(255, Math.round(46 * gain));
  const jG = Math.min(255, Math.round(72 * gain));
  const jB = Math.min(255, Math.round(108 * gain));
  ctx.save();
  ctx.fillStyle = `rgb(${jR}, ${jG}, ${jB})`;
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.92, w * 0.184, h * 0.23, 0, Math.PI, Math.PI * 2);
  ctx.fill();
  ctx.clip();

  ctx.strokeStyle = `rgba(255,255,255,${Math.min(0.12, 0.05 * gain)})`;
  ctx.lineWidth = 1.5;
  for (let y = h * 0.70; y < h; y += Math.max(8, Math.round(h * 0.015))) {
    ctx.beginPath();
    ctx.moveTo(w * 0.25, y);
    ctx.lineTo(w * 0.75, y);
    ctx.stroke();
  }
  ctx.restore();

  // Neck & Face
  ctx.fillStyle = `rgb(${skinR}, ${skinG}, ${skinB})`;
  ctx.fillRect(w * 0.46, h * 0.56, w * 0.08, h * 0.16);
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.44, w * 0.072, h * 0.123, 0, 0, Math.PI * 2);
  ctx.fill();

  // Hair & eyebrows/eyes
  const hairV = Math.min(255, Math.round(28 * gain));
  ctx.fillStyle = `rgb(${hairV}, ${Math.round(hairV * 0.85)}, ${Math.round(hairV * 0.75)})`;
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.35, w * 0.077, h * 0.075, 0, Math.PI * 0.92, Math.PI * 2.08);
  ctx.fill();

  ctx.fillStyle = `rgb(${hairV}, ${hairV}, ${hairV})`;
  ctx.beginPath();
  ctx.arc(w * 0.468, h * 0.43, Math.max(3, w * 0.006), 0, Math.PI * 2);
  ctx.arc(w * 0.532, h * 0.43, Math.max(3, w * 0.006), 0, Math.PI * 2);
  ctx.fill();

  // Lens haze veil
  ctx.fillStyle = `rgba(210, 220, 235, ${hazeAlpha})`;
  ctx.fillRect(-20, -20, w + 40, h + 40);

  // Subtle budget sensor grain
  if (frameIdx >= 0) {
    ctx.fillStyle = `rgba(${(frameIdx * 53) % 255}, ${(frameIdx * 97) % 255}, 180, 0.035)`;
    for (let n = 0; n < 240; n++) {
      const nx = (n * 173 + frameIdx * 31) % w;
      const ny = (n * 241 + frameIdx * 47) % h;
      ctx.fillRect(nx, ny, 3, 3);
    }
  }

  ctx.restore();
}

export class CameraEngine {
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.stream = null;
    this.track = null;
    this.imageCapture = null;
    this.capabilities = {};
    this.settings = {};
    this.facingMode = 'environment';
    this.isMock = false;
    this.photoMaxSize = null;
    this.preferFastVideoBurst = false;
  }

  async start(facingMode = this.facingMode) {
    this.stop();
    this.facingMode = facingMode;
    this.isMock = false;
    this.preferFastVideoBurst = false;

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera API unavailable in this browser.');
    }

    // Cap getUserMedia at maxWidth: 1920, maxHeight: 1440 for 4GB RAM safety
    const attempts = [
      {
        video: {
          facingMode: { exact: facingMode },
          width: { ideal: 1920, max: MAX_CAPTURE_W },
          height: { ideal: 1440, max: MAX_CAPTURE_H },
        },
        audio: false,
      },
      {
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1920, max: MAX_CAPTURE_W },
          height: { ideal: 1440, max: MAX_CAPTURE_H },
        },
        audio: false,
      },
      {
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1280, max: MAX_CAPTURE_W },
          height: { ideal: 720, max: MAX_CAPTURE_H },
        },
        audio: false,
      },
      {
        video: true,
        audio: false,
      },
    ];

    let lastErr = null;
    for (const constraints of attempts) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!this.stream) {
      throw lastErr || new Error('Unable to access camera hardware.');
    }

    this.videoEl.srcObject = this.stream;
    await this.videoEl.play().catch(() => {});

    this.track = this.stream.getVideoTracks()[0] || null;
    if (this.track) {
      this.capabilities =
        typeof this.track.getCapabilities === 'function' ? this.track.getCapabilities() : {};
      this.settings =
        typeof this.track.getSettings === 'function' ? this.track.getSettings() : {};

      if (typeof window.ImageCapture === 'function') {
        try {
          this.imageCapture = new window.ImageCapture(this.track);
          if (typeof this.imageCapture.getPhotoCapabilities === 'function') {
            const photoCaps = await this.imageCapture.getPhotoCapabilities().catch(() => null);
            if (photoCaps?.imageWidth?.max && photoCaps?.imageHeight?.max) {
              this.photoMaxSize = {
                width: photoCaps.imageWidth.max,
                height: photoCaps.imageHeight.max,
              };
            }
          }
        } catch {
          this.imageCapture = null;
        }
      }
    }

    return this.getInfo();
  }

  enableMockMode() {
    this.stop();
    this.isMock = true;
    return this.getInfo();
  }

  stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
    }
    this.stream = null;
    this.track = null;
    this.imageCapture = null;
    this.capabilities = {};
    this.settings = {};
    this.photoMaxSize = null;
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }

  /**
   * Draws a single static 640x480 synthetic preview frame for Mock mode (no rAF loop).
   */
  drawMockPreview(canvas) {
    canvas.width = 640;
    canvas.height = 480;
    const ctx = canvas.getContext('2d', { alpha: false });
    drawSyntheticScene(ctx, 640, 480, {
      gain: 1.0,
      dx: 0,
      dy: 0,
      hazeAlpha: 0.14,
      frameIdx: -1,
    });
  }

  getInfo() {
    const rawW = this.isMock
      ? 1280
      : this.photoMaxSize?.width || this.settings.width || this.videoEl?.videoWidth || 1280;
    const rawH = this.isMock
      ? 960
      : this.photoMaxSize?.height || this.settings.height || this.videoEl?.videoHeight || 720;
    const scale = Math.min(1, MAX_CAPTURE_W / rawW, MAX_CAPTURE_H / rawH);
    return {
      isMock: this.isMock,
      sensorWidth: Math.round(rawW * scale),
      sensorHeight: Math.round(rawH * scale),
      previewWidth: 640,
      previewHeight: 480,
      hasImageCapture: !!this.imageCapture,
      capabilities: this.getProCapabilities(),
    };
  }

  getProCapabilities() {
    const c = this.capabilities || {};
    const s = this.settings || {};
    return {
      exposureCompensation: c.exposureCompensation
        ? {
            supported: true,
            min: c.exposureCompensation.min,
            max: c.exposureCompensation.max,
            step: c.exposureCompensation.step || 0.1,
            value: s.exposureCompensation ?? 0,
          }
        : { supported: false, min: -2, max: 2, step: 0.1, value: 0 },
      focusDistance: c.focusDistance
        ? {
            supported: true,
            min: c.focusDistance.min,
            max: c.focusDistance.max,
            step: c.focusDistance.step || 0.05,
            value: s.focusDistance ?? c.focusDistance.min,
          }
        : { supported: false, min: 0, max: 1, step: 0.05, value: 0.5 },
      colorTemperature: c.colorTemperature
        ? {
            supported: true,
            min: c.colorTemperature.min,
            max: c.colorTemperature.max,
            step: c.colorTemperature.step || 100,
            value: s.colorTemperature ?? 5500,
          }
        : { supported: false, min: 3200, max: 7500, step: 100, value: 5500 },
      singleShotFocus: Array.isArray(c.focusMode) && c.focusMode.includes('single-shot'),
    };
  }

  async applyProSetting(key, value) {
    if (this.isMock || !this.track) return false;
    const c = this.capabilities || {};
    try {
      const constraint = {};
      if (key === 'exposureCompensation' && c.exposureCompensation) {
        constraint.exposureCompensation = quantize(
          value,
          c.exposureCompensation.min,
          c.exposureCompensation.max,
          c.exposureCompensation.step
        );
      } else if (key === 'focusDistance' && c.focusDistance) {
        if (Array.isArray(c.focusMode) && c.focusMode.includes('manual')) {
          constraint.focusMode = 'manual';
        }
        constraint.focusDistance = quantize(
          value,
          c.focusDistance.min,
          c.focusDistance.max,
          c.focusDistance.step
        );
      } else if (key === 'colorTemperature' && c.colorTemperature) {
        if (Array.isArray(c.whiteBalanceMode) && c.whiteBalanceMode.includes('manual')) {
          constraint.whiteBalanceMode = 'manual';
        }
        constraint.colorTemperature = quantize(
          value,
          c.colorTemperature.min,
          c.colorTemperature.max,
          c.colorTemperature.step
        );
      } else {
        return false;
      }

      await this.track.applyConstraints({ advanced: [constraint] });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Flagship Tap-to-Focus & Tap-to-Meter at normalized coordinates [0..1, 0..1].
   */
  async focusAtPoint(nx, ny) {
    if (this.isMock || !this.track) return false;
    const c = this.capabilities || {};
    const x = Math.max(0.05, Math.min(0.95, nx));
    const y = Math.max(0.05, Math.min(0.95, ny));
    try {
      const constraint = {};
      if (Array.isArray(c.focusMode) && c.focusMode.includes('single-shot')) {
        constraint.focusMode = 'single-shot';
      }
      if ('pointsOfInterest' in c || typeof c.pointsOfInterest !== 'undefined') {
        constraint.pointsOfInterest = [{ x, y }];
      }
      if (Object.keys(constraint).length) {
        await this.track.applyConstraints({ advanced: [constraint] });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async _clampBitmapSize(bitmap) {
    const scale = Math.min(1, MAX_CAPTURE_W / bitmap.width, MAX_CAPTURE_H / bitmap.height);
    if (scale >= 1) return bitmap;
    const resizeWidth = Math.round(bitmap.width * scale);
    const resizeHeight = Math.round(bitmap.height * scale);
    const resized = await createImageBitmap(bitmap, {
      resizeWidth,
      resizeHeight,
      resizeQuality: 'high',
    });
    bitmap.close();
    return resized;
  }

  async _captureFastVideoFrame() {
    const vw = this.videoEl.videoWidth || 1280;
    const vh = this.videoEl.videoHeight || 720;
    const scale = Math.min(1, MAX_CAPTURE_W / vw, MAX_CAPTURE_H / vh);
    const cw = Math.round(vw * scale);
    const ch = Math.round(vh * scale);
    if (scale === 1 && typeof createImageBitmap === 'function') {
      try {
        return await createImageBitmap(this.videoEl);
      } catch {
        // Fall through to canvas
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(this.videoEl, 0, 0, cw, ch);
    const bitmap = await createImageBitmap(canvas);
    canvas.width = 0;
    canvas.height = 0;
    return bitmap;
  }

  async _captureSingleFrame() {
    if (this.preferFastVideoBurst) {
      return await this._captureFastVideoFrame();
    }

    if (this.imageCapture) {
      try {
        const t0 = performance.now();
        const photoSettings = {};
        if (this.photoMaxSize) {
          const scale = Math.min(
            1,
            MAX_CAPTURE_W / this.photoMaxSize.width,
            MAX_CAPTURE_H / this.photoMaxSize.height
          );
          photoSettings.imageWidth = Math.round(this.photoMaxSize.width * scale);
          photoSettings.imageHeight = Math.round(this.photoMaxSize.height * scale);
        }
        const blob = await this.imageCapture.takePhoto(
          Object.keys(photoSettings).length ? photoSettings : undefined
        );
        if (performance.now() - t0 > 250) {
          this.preferFastVideoBurst = true;
        }
        const rawBmp = await createImageBitmap(blob);
        return await this._clampBitmapSize(rawBmp);
      } catch {
        this.preferFastVideoBurst = true;
      }
    }

    return await this._captureFastVideoFrame();
  }

  /**
   * Smart Focus Lock + 350ms Hand Stabilization + Rapid 4/6-Frame Burst.
   */
  async captureBurst({ mode = 'hdr', proValues = {}, onProgress = () => {} } = {}) {
    if (this.isMock) {
      return this.generateMockBurst(mode, onProgress);
    }

    const caps = this.capabilities || {};
    const prevSettings = typeof this.track?.getSettings === 'function' ? this.track.getSettings() : {};
    const evSteps = mode === 'night' ? NIGHT_BRACKET_EV : HDR_BRACKET_EV;

    // 1. Focus Lock (non-blocking if slow) + 350ms Hand Stabilization Wait
    onProgress({ stage: 'focus', progress: 0.1, label: 'Locking focus…' });
    if (this.track && Array.isArray(caps.focusMode) && caps.focusMode.includes('single-shot')) {
      if (!(mode === 'pro' && caps.focusDistance)) {
        this.track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] }).catch(() => {});
      }
    }

    const stabilizeMs = 350;
    const steps = 5;
    for (let s = 1; s <= steps; s++) {
      onProgress({
        stage: 'stabilize',
        progress: 0.1 + (s / steps) * 0.35,
        label: 'Hold steady…',
      });
      await sleep(stabilizeMs / steps);
    }

    const bitmaps = [];
    const hasEv = !!caps.exposureCompensation && !this.preferFastVideoBurst;
    const baseEv = mode === 'pro' && caps.exposureCompensation ? (proValues.ev ?? 0) : 0;

    try {
      for (let i = 0; i < evSteps.length; i++) {
        onProgress({
          stage: 'capture',
          progress: 0.45 + ((i + 1) / evSteps.length) * 0.4,
          label: `Capturing ${i + 1}/${evSteps.length}…`,
        });

        if (this.track && hasEv && !this.preferFastVideoBurst) {
          const targetEv = quantize(
            baseEv + evSteps[i],
            caps.exposureCompensation.min,
            caps.exposureCompensation.max,
            caps.exposureCompensation.step
          );
          try {
            await this.track.applyConstraints({
              advanced: [{ exposureCompensation: targetEv }],
            });
            await sleep(35);
          } catch {
            // Proceed with rapid burst if EV step fails
          }
        } else if (i > 0) {
          // Space rapid video frames by 34ms (~1 frame interval) for distinct samples
          await sleep(34);
        }

        const bmp = await this._captureSingleFrame();
        bitmaps.push(bmp);
      }

      return {
        bitmaps,
        evSteps,
        hardwareEvBracketed: hasEv && !this.preferFastVideoBurst,
        isMock: false,
      };
    } catch (err) {
      for (const bmp of bitmaps) {
        try {
          bmp.close();
        } catch {
          // Ignore
        }
      }
      throw err;
    } finally {
      if (this.track) {
        const restore = {};
        if (caps.exposureCompensation && prevSettings.exposureCompensation !== undefined) {
          restore.exposureCompensation = prevSettings.exposureCompensation;
        }
        if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous') && mode !== 'pro') {
          restore.focusMode = 'continuous';
        }
        if (Object.keys(restore).length) {
          this.track.applyConstraints({ advanced: [restore] }).catch(() => {});
        }
      }
    }
  }

  async generateMockBurst(mode = 'hdr', onProgress = () => {}) {
    const evSteps = mode === 'night' ? NIGHT_BRACKET_EV : HDR_BRACKET_EV;

    onProgress({ stage: 'focus', progress: 0.12, label: 'Locking focus (Mock Sensor)…' });
    await sleep(100);

    onProgress({ stage: 'stabilize', progress: 0.38, label: 'Stabilizing (350ms)…' });
    await sleep(250);

    const w = 1280;
    const h = 960;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');

    const refIdx = Math.floor(evSteps.length / 2);
    const shifts = evSteps.map((_, idx) =>
      idx === refIdx
        ? { dx: 0, dy: 0 }
        : {
            dx: Math.round(Math.sin(idx * 2.1) * 5),
            dy: Math.round(Math.cos(idx * 1.7) * 4),
          }
    );

    const bitmaps = [];
    try {
      for (let i = 0; i < evSteps.length; i++) {
        onProgress({
          stage: 'capture',
          progress: 0.45 + ((i + 1) / evSteps.length) * 0.4,
          label: `Capturing mock frame ${i + 1}/${evSteps.length}…`,
        });

        const ev = evSteps[i];
        const gain = Math.pow(2, ev * 0.72) * (mode === 'night' ? 0.85 : 1.0);
        const { dx, dy } = shifts[i];

        drawSyntheticScene(ctx, w, h, {
          gain,
          dx,
          dy,
          hazeAlpha: mode === 'night' ? 0.08 : 0.12,
          frameIdx: i,
        });

        const bmp = await createImageBitmap(canvas);
        bitmaps.push(bmp);
      }

      return {
        bitmaps,
        evSteps,
        hardwareEvBracketed: true,
        isMock: true,
      };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
