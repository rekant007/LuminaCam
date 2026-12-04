/**
 * Lumina Image Core (Sprint 01)
 * - Hardware-accelerated native 60fps <video> viewfinder (zero live WebGL loop).
 * - Full-res capture via ImageCapture.takePhoto() with <canvas>, Mock, and File Upload fallbacks.
 * - Standardizes frames into LuminaFrame:
 *   { width, height, texture, originalBitmap, metadata: { timestamp, lumaAvg, awbGain, processingLog: [] } }
 * - Maintains a reusable WebGL2 FBO & ping-pong texture pool (no per-shot reallocation).
 */

export const COMMON_VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
uniform float u_flipY;
out vec2 v_uv;
void main() {
  vec2 uv = a_pos * 0.5 + 0.5;
  v_uv = vec2(uv.x, mix(uv.y, 1.0 - uv.y, u_flipY));
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

export function compileShader(gl, type, source, label) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile error (${label}): ${log}`);
  }
  return shader;
}

export function linkProgram(gl, vertSrc, fragSrc, label) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc, `${label}:vert`);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc, `${label}:frag`);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link error (${label}): ${log}`);
  }
  return prog;
}

function drawSyntheticTestScene(ctx, w, h, { dx = 0, dy = 0, seed = 0 } = {}) {
  ctx.save();
  ctx.fillStyle = '#070a10';
  ctx.fillRect(0, 0, w, h);
  ctx.translate(dx, dy);

  // Backlit bright window / sky gradient (tests highlight roll-off)
  const sky = ctx.createLinearGradient(0, 0, 0, h * 0.54);
  sky.addColorStop(0, '#3b73b8');
  sky.addColorStop(0.65, '#8ec2ec');
  sky.addColorStop(1, '#fff6df');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h * 0.54);

  // Bright sun disc near clipping
  ctx.fillStyle = 'rgba(255, 250, 232, 0.98)';
  ctx.beginPath();
  ctx.arc(w * 0.78, h * 0.18, Math.round(w * 0.045), 0, Math.PI * 2);
  ctx.fill();

  // Dim indoor foreground & architectural shadows (tests log shadow recovery & YCbCr denoise)
  ctx.fillStyle = '#18202c';
  ctx.fillRect(0, h * 0.48, w, h * 0.52);

  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 4; col++) {
      const wx = Math.round(w * 0.05) + col * Math.round(w * 0.055);
      const wy = h * 0.54 + row * Math.round(h * 0.068);
      const lit = (row + col) % 3 === 0;
      ctx.fillStyle = lit ? '#8e6d3d' : '#242f40';
      ctx.fillRect(wx, wy, Math.round(w * 0.032), Math.round(h * 0.042));
    }
  }

  // Fine text for Laplacian Edge Sharpness testing
  ctx.fillStyle = '#9aa8be';
  ctx.font = `700 ${Math.max(14, Math.round(w * 0.024))}px system-ui, sans-serif`;
  ctx.fillText('LUMINA ENGINE • SPRINT 01', Math.round(w * 0.05), h * 0.45);

  // Dark backlit portrait subject (tests warm skin tones + 65% detail preservation)
  ctx.fillStyle = '#1f324a';
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.92, w * 0.18, h * 0.22, 0, Math.PI, Math.PI * 2);
  ctx.fill();

  // Warm shadowed skin tone with slight indoor cyan/green sensor cast
  ctx.fillStyle = '#73584b';
  ctx.fillRect(w * 0.46, h * 0.56, w * 0.08, h * 0.16);
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.44, w * 0.072, w * 0.092, 0, 0, Math.PI * 2);
  ctx.fill();

  // Hair & facial details (eyes + eyebrows)
  ctx.fillStyle = '#181412';
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.35, w * 0.077, w * 0.056, 0, Math.PI * 0.92, Math.PI * 2.08);
  ctx.fill();

  ctx.beginPath();
  ctx.arc(w * 0.468, h * 0.43, Math.max(3, w * 0.006), 0, Math.PI * 2);
  ctx.arc(w * 0.532, h * 0.43, Math.max(3, w * 0.006), 0, Math.PI * 2);
  ctx.fill();

  // Subtle plastic-lens haze veil & color speckles
  ctx.fillStyle = 'rgba(205, 222, 232, 0.10)';
  ctx.fillRect(0, 0, w, h);

  for (let i = 0; i < 420; i++) {
    ctx.fillStyle = i % 2 === 0 ? 'rgba(40, 210, 175, 0.09)' : 'rgba(220, 90, 160, 0.08)';
    ctx.fillRect((i * 197 + seed * 37) % w, (i * 263 + seed * 53) % h, 2, 2);
  }
  ctx.restore();
}

export class LuminaImageCore {
  constructor(videoEl, { lowMemory = false } = {}) {
    this.videoEl = videoEl;
    this.lowMemory = lowMemory;
    this.stream = null;
    this.track = null;
    this.imageCapture = null;
    this.facingMode = 'environment';
    this.isMock = false;
    this.photoMaxSize = null;

    // 1.0 pixel ratio locked internal WebGL2 canvas
    this.canvas = document.createElement('canvas');
    this.gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });

    if (!this.gl) {
      throw new Error('WebGL2 is required for the Lumina Imaging Engine.');
    }

    const gl = this.gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    this.hasFloatBuffer = !lowMemory && !!gl.getExtension('EXT_color_buffer_float');

    // Fullscreen quad VAO/VBO created once
    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    // Reusable texture & ping-pong FBO pool (overwritten across captures)
    this.pool = {
      width: 0,
      height: 0,
      sourceTex: null,
      rtA: null,
      rtB: null,
    };
  }

  async startCamera(facingMode = this.facingMode, { maxWidth = 1920, maxHeight = 1440 } = {}) {
    this.stopCamera();
    this.facingMode = facingMode;
    this.isMock = false;

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera API unavailable in this browser.');
    }

    const attempts = [
      {
        video: {
          facingMode: { exact: facingMode },
          width: { ideal: maxWidth, max: maxWidth },
          height: { ideal: maxHeight, max: maxHeight },
        },
        audio: false,
      },
      {
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: maxWidth, max: maxWidth },
          height: { ideal: maxHeight, max: maxHeight },
        },
        audio: false,
      },
      {
        video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      },
      { video: true, audio: false },
    ];

    let lastErr = null;
    for (const c of attempts) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia(c);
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
    if (this.track && typeof window.ImageCapture === 'function') {
      try {
        this.imageCapture = new window.ImageCapture(this.track);
        if (typeof this.imageCapture.getPhotoCapabilities === 'function') {
          const caps = await this.imageCapture.getPhotoCapabilities().catch(() => null);
          if (caps?.imageWidth?.max && caps?.imageHeight?.max) {
            this.photoMaxSize = { width: caps.imageWidth.max, height: caps.imageHeight.max };
          }
        }
      } catch {
        this.imageCapture = null;
      }
    }

    return this.getStreamInfo();
  }

  enableMockMode(canvasEl) {
    this.stopCamera();
    this.isMock = true;
    if (canvasEl) {
      canvasEl.width = 640;
      canvasEl.height = 480;
      drawSyntheticTestScene(canvasEl.getContext('2d', { alpha: false }), 640, 480);
    }
    return this.getStreamInfo();
  }

  stopCamera() {
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
    }
    this.stream = null;
    this.track = null;
    this.imageCapture = null;
    this.photoMaxSize = null;
    if (this.videoEl) this.videoEl.srcObject = null;
  }

  getStreamInfo() {
    if (this.isMock) {
      return { isMock: true, width: 1280, height: 960, hasImageCapture: false };
    }
    const settings = typeof this.track?.getSettings === 'function' ? this.track.getSettings() : {};
    return {
      isMock: false,
      width: this.photoMaxSize?.width || settings.width || this.videoEl?.videoWidth || 1280,
      height: this.photoMaxSize?.height || settings.height || this.videoEl?.videoHeight || 720,
      hasImageCapture: !!this.imageCapture,
    };
  }

  async captureBitmap({ maxWidth = 1920, maxHeight = 1440 } = {}) {
    if (this.isMock) {
      const c = document.createElement('canvas');
      c.width = 1280;
      c.height = 960;
      drawSyntheticTestScene(c.getContext('2d', { alpha: false }), 1280, 960);
      const bmp = await createImageBitmap(c);
      c.width = 0;
      c.height = 0;
      return bmp;
    }

    if (this.imageCapture) {
      try {
        const photoSettings = {};
        if (this.photoMaxSize) {
          const s = Math.min(1, maxWidth / this.photoMaxSize.width, maxHeight / this.photoMaxSize.height);
          photoSettings.imageWidth = Math.round(this.photoMaxSize.width * s);
          photoSettings.imageHeight = Math.round(this.photoMaxSize.height * s);
        }
        const blob = await this.imageCapture.takePhoto(
          Object.keys(photoSettings).length ? photoSettings : undefined
        );
        return await createImageBitmap(blob);
      } catch {
        // Fall through to <video> high-res canvas capture
      }
    }

    return await this._captureVideoBitmap(maxWidth, maxHeight);
  }

  async _captureVideoBitmap(maxWidth = 1920, maxHeight = 1440) {
    const vw = this.videoEl.videoWidth || 1280;
    const vh = this.videoEl.videoHeight || 720;
    const scale = Math.min(1, maxWidth / vw, maxHeight / vh);
    const cw = Math.round(vw * scale);
    const ch = Math.round(vh * scale);
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    c.getContext('2d', { alpha: false }).drawImage(this.videoEl, 0, 0, cw, ch);
    const bmp = await createImageBitmap(c);
    c.width = 0;
    c.height = 0;
    return bmp;
  }

  /**
   * Captures a rapid 3-5 frame burst for the Python Imaging Backend,
   * switching to 34ms video-frame burst if hardware takePhoto() exceeds 250ms.
   */
  async captureBurst({ count = 4, maxWidth = 1920, maxHeight = 1440, onProgress = () => {} } = {}) {
    const n = Math.max(1, Math.min(5, count));
    const bitmaps = [];

    if (this.isMock) {
      const c = document.createElement('canvas');
      c.width = 1280;
      c.height = 960;
      const ctx = c.getContext('2d', { alpha: false });
      try {
        for (let i = 0; i < n; i++) {
          onProgress(`Capturing mock burst ${i + 1}/${n}…`);
          drawSyntheticTestScene(ctx, 1280, 960, {
            dx: i === 0 ? 0 : Math.round(Math.sin(i * 2.1) * 5),
            dy: i === 0 ? 0 : Math.round(Math.cos(i * 1.7) * 4),
            seed: i + 1,
          });
          bitmaps.push(await createImageBitmap(c));
        }
        return bitmaps;
      } finally {
        c.width = 0;
        c.height = 0;
      }
    }

    let useFastVideo = !this.imageCapture;
    for (let i = 0; i < n; i++) {
      onProgress(`Capturing burst ${i + 1}/${n}…`);
      if (!useFastVideo) {
        const t0 = performance.now();
        const bmp = await this.captureBitmap({ maxWidth, maxHeight });
        bitmaps.push(bmp);
        if (performance.now() - t0 > 250) {
          useFastVideo = true;
        }
      } else {
        if (i > 0) await new Promise((r) => setTimeout(r, 34));
        bitmaps.push(await this._captureVideoBitmap(maxWidth, maxHeight));
      }
    }
    return bitmaps;
  }

  _createPooledTarget(width, height) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const internalFormat = this.hasFloatBuffer ? gl.RGBA16F : gl.RGBA8;
    const type = this.hasFloatBuffer ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RGBA, type, null);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && this.hasFloatBuffer) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo };
  }

  /**
   * Ensures pooled sourceTex, rtA, and rtB exist at exact (width, height),
   * overwriting existing textures when dimensions match to prevent VRAM churn.
   */
  ensurePool(width, height) {
    const gl = this.gl;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    if (this.pool.width === width && this.pool.height === height && this.pool.sourceTex) {
      return this.pool;
    }

    this._releasePoolBuffers();

    const src = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    this.pool = {
      width,
      height,
      sourceTex: src,
      rtA: this._createPooledTarget(width, height),
      rtB: this._createPooledTarget(width, height),
    };
    return this.pool;
  }

  _analyzeProxy(bitmap) {
    const pw = 192;
    const ph = Math.max(64, Math.round((bitmap.height / bitmap.width) * pw));
    const c = document.createElement('canvas');
    c.width = pw;
    c.height = ph;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, pw, ph);
    const { data } = ctx.getImageData(0, 0, pw, ph);
    c.width = 0;
    c.height = 0;

    let sumY = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let valid = 0;
    const n = pw * ph;
    for (let i = 0; i < n; i++) {
      const idx = i * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      sumY += y;
      if (y > 26 && y < 228) {
        sumR += r;
        sumG += g;
        sumB += b;
        valid++;
      }
    }

    const lumaAvg = Number((sumY / (n * 255)).toFixed(3));
    let awbR = 1.0;
    let awbB = 1.0;
    if (valid > 64 && sumR > 0 && sumG > 0 && sumB > 0) {
      awbR = Math.max(0.88, Math.min(1.14, 1.0 + (sumG / sumR - 1.0) * 0.5));
      awbB = Math.max(0.88, Math.min(1.14, 1.0 + (sumG / sumB - 1.0) * 0.5));
    }

    return {
      lumaAvg,
      awbGain: [Number(awbR.toFixed(3)), 1.0, Number(awbB.toFixed(3))],
    };
  }

  /**
   * Standardizes any ImageBitmap into a LuminaFrame and uploads it into the
   * reusable WebGL2 source texture without re-allocating GPU buffers.
   */
  async createLuminaFrame(rawBitmap, { maxWidth = 1920, maxHeight = 1440 } = {}) {
    const t0 = performance.now();
    const scale = Math.min(
      1,
      maxWidth / rawBitmap.width,
      maxHeight / rawBitmap.height,
      this.maxTextureSize / Math.max(rawBitmap.width, rawBitmap.height)
    );

    let bitmap = rawBitmap;
    if (scale < 1) {
      bitmap = await createImageBitmap(rawBitmap, {
        resizeWidth: Math.round(rawBitmap.width * scale),
        resizeHeight: Math.round(rawBitmap.height * scale),
        resizeQuality: 'high',
      });
      rawBitmap.close();
    }

    const width = bitmap.width;
    const height = bitmap.height;
    const { lumaAvg, awbGain } = this._analyzeProxy(bitmap);

    const pool = this.ensurePool(width, height);
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, pool.sourceTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);

    const ms = Math.round((performance.now() - t0) * 10) / 10;

    return {
      width,
      height,
      texture: pool.sourceTex,
      originalBitmap: bitmap,
      metadata: {
        timestamp: Date.now(),
        lumaAvg,
        awbGain,
        processingLog: [{ engine: 'L-ImageCore', ms, detail: `${width}×${height}` }],
      },
    };
  }

  drawQuad(program, targetFbo, width, height) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);
    gl.uniform1f(gl.getUniformLocation(program, 'u_flipY'), targetFbo === null ? 1.0 : 0.0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  _releasePoolBuffers() {
    const gl = this.gl;
    if (this.pool.sourceTex) gl.deleteTexture(this.pool.sourceTex);
    if (this.pool.rtA) {
      gl.deleteTexture(this.pool.rtA.tex);
      gl.deleteFramebuffer(this.pool.rtA.fbo);
    }
    if (this.pool.rtB) {
      gl.deleteTexture(this.pool.rtB.tex);
      gl.deleteFramebuffer(this.pool.rtB.fbo);
    }
    this.pool = { width: 0, height: 0, sourceTex: null, rtA: null, rtB: null };
  }

  dispose() {
    this.stopCamera();
    this._releasePoolBuffers();
    const gl = this.gl;
    if (gl) {
      gl.deleteBuffer(this.vbo);
      gl.deleteVertexArray(this.vao);
    }
  }
}
