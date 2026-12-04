import { COMMON_VERTEX_SHADER, linkProgram } from '../core/lumina-core.js';

/**
 * L-ClearDetail Engine
 * - Converts RGB to YCbCr to smooth color speckles in Cb/Cr channels
 * - Conservative Bilateral Denoising on flat areas (no plastic skin)
 * - Blends back 65% of extracted high-frequency luminance micro-textures
 * - Anti-halo radius-1.0px Unsharp Mask clamped to local 3x3 bounds
 */

const CLEARDETAIL_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform vec2 u_texelSize;
uniform float u_lumaAvg;

vec3 rgbToYCbCr(vec3 c) {
  float y  =  0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  float cb = -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b + 0.5;
  float cr =  0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b + 0.5;
  return vec3(y, cb, cr);
}

vec3 yCbCrToRgb(vec3 ycc) {
  float y = ycc.x;
  float cb = ycc.y - 0.5;
  float cr = ycc.z - 0.5;
  return vec3(
    y + 1.402 * cr,
    y - 0.344136 * cb - 0.714136 * cr,
    y + 1.772 * cb
  );
}

void main() {
  vec3 centerRgb = texture(u_tex, v_uv).rgb;
  vec3 centerYcc = rgbToYCbCr(centerRgb);

  float dimWeight = smoothstep(0.45, 0.14, u_lumaAvg);
  float shadowFactor = 1.0 - smoothstep(0.08, 0.45, centerYcc.x);
  float sigmaSpace = 2.0;
  float sigmaLuma = mix(0.022, 0.036, shadowFactor) * mix(1.0, 1.20, dimWeight);
  float sigmaChroma = mix(0.085, 0.155, shadowFactor) * mix(1.0, 1.28, dimWeight);

  float invSpace2 = -0.5 / (sigmaSpace * sigmaSpace);
  float invLuma2 = -0.5 / (sigmaLuma * sigmaLuma);
  float invChroma2 = -0.5 / (sigmaChroma * sigmaChroma);

  float sumY = centerYcc.x;
  float wY = 1.0;
  vec2 sumC = centerYcc.yz;
  float wC = 1.0;

  // 1. Inner 3x3 ring (8 taps): extracts Gaussian blur & local bounds + inner bilateral
  float blurL = centerYcc.x * 4.0;
  float gSum = 4.0;
  float minL3 = centerYcc.x;
  float maxL3 = centerYcc.x;

  for (int gy = -1; gy <= 1; gy++) {
    for (int gx = -1; gx <= 1; gx++) {
      if (gx == 0 && gy == 0) continue;
      vec2 off = vec2(float(gx), float(gy)) * u_texelSize;
      vec3 sYcc = rgbToYCbCr(texture(u_tex, clamp(v_uv + off, 0.0, 1.0)).rgb);

      float gw = (gx == 0 || gy == 0) ? 2.0 : 1.0;
      blurL += sYcc.x * gw;
      gSum += gw;
      minL3 = min(minL3, sYcc.x);
      maxL3 = max(maxL3, sYcc.x);

      float d2 = float(gx * gx + gy * gy);
      float wSpace = exp(d2 * invSpace2);
      float dL = sYcc.x - centerYcc.x;
      float weightL = wSpace * exp(dL * dL * invLuma2);
      sumY += sYcc.x * weightL;
      wY += weightL;

      vec2 dC = sYcc.yz - centerYcc.yz;
      float weightC = wSpace * exp((dot(dC, dC) + dL * dL * 0.20) * invChroma2);
      sumC += sYcc.yz * weightC;
      wC += weightC;
    }
  }

  // 2. Outer 2.5px 8-tap ring to smooth medium-scale Cb/Cr color speckles
  for (int i = 0; i < 8; i++) {
    float angle = float(i) * 0.78539816;
    vec2 d = vec2(cos(angle), sin(angle)) * 2.5;
    vec3 sYcc = rgbToYCbCr(texture(u_tex, clamp(v_uv + d * u_texelSize, 0.0, 1.0)).rgb);

    float wSpace = exp(6.25 * invSpace2);
    float dL = sYcc.x - centerYcc.x;
    float weightL = wSpace * exp(dL * dL * invLuma2);
    sumY += sYcc.x * weightL;
    wY += weightL;

    vec2 dC = sYcc.yz - centerYcc.yz;
    float weightC = wSpace * exp((dot(dC, dC) + dL * dL * 0.20) * invChroma2);
    sumC += sYcc.yz * weightC;
    wC += weightC;
  }

  blurL /= gSum;
  float hiFreq = centerYcc.x - blurL;
  // Gate high-frequency restoration away from large silhouette step edges (prevents white halos)
  float stepGuard = 1.0 - smoothstep(0.14, 0.30, maxL3 - minL3);
  float denoisedY = sumY / max(wY, 1e-5);

  // 3. Blend back 65% of high-frequency luminance micro-textures onto denoised base
  float restoredY = clamp(denoisedY + clamp(hiFreq, -0.06, 0.06) * stepGuard * 0.65, 0.0, 1.0);

  // 4. Anti-halo radius-1.0px Unsharp Mask clamped strictly to 3x3 neighborhood bounds
  float noiseGate = mix(0.005, 0.010, dimWeight * shadowFactor);
  float coring = smoothstep(noiseGate, noiseGate + 0.020, abs(hiFreq));
  float hiGuard = 1.0 - smoothstep(0.76, 0.96, centerYcc.x);
  float sharpAmount = mix(0.55, 0.72, dimWeight);
  float sharpDelta = hiFreq * sharpAmount * coring * hiGuard;

  float finalY = clamp(restoredY + sharpDelta, min(minL3, restoredY), max(maxL3, restoredY));
  vec3 cleanYcc = vec3(finalY, sumC / max(wC, 1e-5));
  fragColor = vec4(clamp(yCbCrToRgb(cleanYcc), 0.0, 1.0), 1.0);
}
`;

export class LClearDetailEngine {
  constructor(gl) {
    this.gl = gl;
    this.program = linkProgram(gl, COMMON_VERTEX_SHADER, CLEARDETAIL_FRAGMENT, 'L-ClearDetail');
    this.locs = {
      tex: gl.getUniformLocation(this.program, 'u_tex'),
      texelSize: gl.getUniformLocation(this.program, 'u_texelSize'),
      lumaAvg: gl.getUniformLocation(this.program, 'u_lumaAvg'),
    };
  }

  isLinked() {
    return !!this.gl.getProgramParameter(this.program, this.gl.LINK_STATUS);
  }

  run(core, frame, targetRT) {
    const gl = this.gl;
    const t0 = performance.now();

    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, frame.texture);
    gl.uniform1i(this.locs.tex, 0);
    gl.uniform2f(this.locs.texelSize, 1.0 / frame.width, 1.0 / frame.height);
    gl.uniform1f(this.locs.lumaAvg, frame.metadata.lumaAvg ?? 0.4);

    core.drawQuad(this.program, targetRT ? targetRT.fbo : null, frame.width, frame.height);
    gl.finish();

    const ms = Math.round((performance.now() - t0) * 10) / 10;
    if (targetRT) frame.texture = targetRT.tex;
    frame.metadata.processingLog.push({
      engine: 'L-ClearDetail',
      ms,
      detail: '65% hi-freq + 1.0px unsharp',
    });
    return frame;
  }

  dispose() {
    this.gl.deleteProgram(this.program);
  }
}
