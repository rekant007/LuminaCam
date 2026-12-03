/**
 * Tuned WebGL2 Computational Photography Pipeline (4GB RAM Optimized, <100ms GPU).
 *
 * Stages:
 *  1. Mertens-Style Exposure Fusion (+ temporal HDR+ merge for locked-AE streams)
 *  2. Frequency-Separated Bilateral Denoise (50% conservative sigmaColor + 65% micro-texture blend)
 *  3. Flagship Local Contrast (radius 12px, amount 0.25) + Black-Level Dehaze (0.03) + Radius-1.0px Unsharp (0.55)
 *  4. Flagship Color Science Profiles (Pixel True / Leica Cinema / iPhone Vivid)
 *  5. Super-Resolution Bicubic Upscale & Edge Sharpen (capped at 3.0x)
 *  6. Progressive Lens Bokeh (DSLR Portrait mode)
 *
 * Also provides LiveViewfinderGL for 640x480 real-time "Raw vs. Flagship" split preview.
 */

const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
uniform float u_flipY;
out vec2 v_uv;
void main() {
  vec2 uv = a_pos * 0.5 + 0.5;
  v_uv = vec2(uv.x, mix(uv.y, 1.0 - uv.y, u_flipY));
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Stage 1: Mertens-Style Exposure Fusion + Temporal Burst Merge
const FUSION_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_frame0;
uniform sampler2D u_frame1;
uniform sampler2D u_frame2;
uniform sampler2D u_frame3;
uniform sampler2D u_frame4;
uniform sampler2D u_frame5;

uniform int u_frameCount;
uniform int u_refIndex;
uniform vec2 u_offsets[6];
uniform float u_weights[6];
uniform vec2 u_texelSize;
uniform float u_nightMode;
uniform float u_hasEvBracket;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

vec3 sampleFrame(int idx, vec2 uv) {
  vec2 clamped = clamp(uv, vec2(0.0), vec2(1.0));
  if (idx == 0) return texture(u_frame0, clamped).rgb;
  if (idx == 1) return texture(u_frame1, clamped).rgb;
  if (idx == 2) return texture(u_frame2, clamped).rgb;
  if (idx == 3) return texture(u_frame3, clamped).rgb;
  if (idx == 4) return texture(u_frame4, clamped).rgb;
  return texture(u_frame5, clamped).rgb;
}

float computeContrast(int idx, vec2 uv) {
  float lC = getLuma(sampleFrame(idx, uv));
  float lL = getLuma(sampleFrame(idx, uv - vec2(u_texelSize.x, 0.0)));
  float lR = getLuma(sampleFrame(idx, uv + vec2(u_texelSize.x, 0.0)));
  float lU = getLuma(sampleFrame(idx, uv + vec2(0.0, u_texelSize.y)));
  float lD = getLuma(sampleFrame(idx, uv - vec2(0.0, u_texelSize.y)));
  return abs(4.0 * lC - lL - lR - lU - lD);
}

void main() {
  vec3 refRgb = sampleFrame(u_refIndex, v_uv);
  float refLuma = getLuma(refRgb);

  float maxEvSpread = 0.0;
  for (int i = 0; i < 6; i++) {
    if (i >= u_frameCount) break;
    vec2 uv = clamp(v_uv + u_offsets[i], 0.0, 1.0);
    maxEvSpread = max(maxEvSpread, abs(getLuma(sampleFrame(i, uv)) - refLuma));
  }
  float isTrueBracket = u_hasEvBracket * smoothstep(0.04, 0.14, maxEvSpread);

  vec3 accum = vec3(0.0);
  float totalW = 0.0;

  float targetMid = mix(0.50, 0.56, u_nightMode);
  float sigmaExp = mix(0.23, 0.27, u_nightMode);

  for (int i = 0; i < 6; i++) {
    if (i >= u_frameCount) break;
    float alignW = u_weights[i];
    if (alignW <= 0.001) continue;

    vec2 uv = v_uv + u_offsets[i];
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) continue;

    vec3 rgb = sampleFrame(i, uv);
    float luma = getLuma(rgb);
    float lumaDelta = abs(luma - refLuma);

    // Mertens exposure fusion weights (smooth 5-tap RGB for exposedness prevents 1px edge seams)
    vec3 sL = sampleFrame(i, uv - vec2(u_texelSize.x, 0.0));
    vec3 sR = sampleFrame(i, uv + vec2(u_texelSize.x, 0.0));
    vec3 sU = sampleFrame(i, uv + vec2(0.0, u_texelSize.y));
    vec3 sD = sampleFrame(i, uv - vec2(0.0, u_texelSize.y));
    vec3 smoothRgb = rgb * 0.4 + (sL + sR + sU + sD) * 0.15;

    float contrast = computeContrast(i, uv) + 0.015;
    float meanC = (smoothRgb.r + smoothRgb.g + smoothRgb.b) * 0.333333;
    float sat = sqrt(
      ((smoothRgb.r - meanC) * (smoothRgb.r - meanC) +
       (smoothRgb.g - meanC) * (smoothRgb.g - meanC) +
       (smoothRgb.b - meanC) * (smoothRgb.b - meanC)) * 0.333333
    ) + 0.01;
    vec3 diff = smoothRgb - vec3(targetMid);
    vec3 exp3 = exp(-(diff * diff) / (2.0 * sigmaExp * sigmaExp));
    float exposedness = exp3.r * exp3.g * exp3.b + 0.002;
    float ghostGuard = (i == u_refIndex) ? 1.0 : mix(0.35, 1.0, exp(-lumaDelta * lumaDelta * 3.5));
    float wMertens = pow(contrast, 0.25) * pow(sat, 0.45) * pow(exposedness, 1.15) * ghostGuard;

    // Temporal noise-reduction fallback for same-exposure bursts
    float wTemporal = (i == u_refIndex) ? 1.0 : exp(-(lumaDelta * lumaDelta) / 0.014);

    float w = mix(wTemporal, wMertens, isTrueBracket) * alignW;
    accum += rgb * w;
    totalW += w;
  }

  vec3 fused = (totalW > 1e-5) ? (accum / totalW) : refRgb;

  // Night Sight clean shadow lift after multi-frame stack
  if (u_nightMode > 0.5) {
    float lum = getLuma(fused);
    float shadowMask = 1.0 - smoothstep(0.05, 0.55, lum);
    fused = pow(max(fused, vec3(0.0)), vec3(mix(1.0, 0.74, shadowMask)));
  }

  fragColor = vec4(clamp(fused, 0.0, 1.0), 1.0);
}
`;

// Stage 2: Frequency-Separated Bilateral Denoise (No Plastic Skin)
// Conservative sigmaColor (reduced 50%) + 65% high-frequency micro-texture preservation
const DENOISE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform vec2 u_texelSize;
uniform float u_nightMode;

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

  // Conservative bilateral denoise (sigmaColor reduced 50%) + frequency separation in 17 taps
  float shadowFactor = 1.0 - smoothstep(0.08, 0.45, centerYcc.x);
  float sigmaSpace = 2.0;
  float sigmaLuma = mix(0.022, 0.036, shadowFactor) * mix(1.0, 1.25, u_nightMode);
  float sigmaChroma = mix(0.075, 0.125, shadowFactor) * mix(1.0, 1.25, u_nightMode);

  float invSpace2 = -0.5 / (sigmaSpace * sigmaSpace);
  float invLuma2 = -0.5 / (sigmaLuma * sigmaLuma);
  float invChroma2 = -0.5 / (sigmaChroma * sigmaChroma);

  float sumY = centerYcc.x;
  float wY = 1.0;
  vec2 sumC = centerYcc.yz;
  float wC = 1.0;

  float smoothL = centerYcc.x * 4.0;
  float gSum = 4.0;
  float minL3 = centerYcc.x;
  float maxL3 = centerYcc.x;

  // Inner 3x3 ring (8 taps): feeds both high-freq detail extraction & bilateral denoise
  for (int gy = -1; gy <= 1; gy++) {
    for (int gx = -1; gx <= 1; gx++) {
      if (gx == 0 && gy == 0) continue;
      vec2 off = vec2(float(gx), float(gy)) * u_texelSize;
      vec3 sYcc = rgbToYCbCr(texture(u_tex, clamp(v_uv + off, 0.0, 1.0)).rgb);

      float gw = (gx == 0 || gy == 0) ? 2.0 : 1.0;
      smoothL += sYcc.x * gw;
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
      float weightC = wSpace * exp((dot(dC, dC) + dL * dL * 0.25) * invChroma2);
      sumC += sYcc.yz * weightC;
      wC += weightC;
    }
  }

  // Outer 2.5px 8-tap ring for 2-4px low-light chroma/luma grain blotches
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
    float weightC = wSpace * exp((dot(dC, dC) + dL * dL * 0.25) * invChroma2);
    sumC += sYcc.yz * weightC;
    wC += weightC;
  }

  smoothL /= gSum;
  float hiFreqDetail = centerYcc.x - smoothL;
  float stepGuard = 1.0 - smoothstep(0.14, 0.30, maxL3 - minL3);
  float detailClamp = clamp(hiFreqDetail, -0.06, 0.06) * stepGuard;

  float denoisedY = sumY / max(wY, 1e-5);
  // Restore 65% of micro-textures back onto denoised image
  float restoredY = clamp(denoisedY + detailClamp * 0.65, 0.0, 1.0);

  vec3 cleanYcc = vec3(restoredY, sumC / max(wC, 1e-5));
  fragColor = vec4(clamp(yCbCrToRgb(cleanYcc), 0.0, 1.0), 1.0);
}
`;

// Stage 3: Flagship Local Contrast (radius 12px, amount 0.25), Black-Level Dehaze (0.03),
// and Targeted Radius-1.0px Anti-Halo Unsharp Mask (amount 0.55)
const CLARITY_SHARPEN_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform vec2 u_texelSize;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec3 center = texture(u_tex, v_uv).rgb;
  float centerL = getLuma(center);

  // 1. Subtle black-level dehaze (blackPoint: 0.03) gated by local dark channel
  float minDark = min(center.r, min(center.g, center.b));
  float baseLSum = centerL;
  float baseWSum = 1.0;
  float invRange2 = -0.5 / (0.14 * 0.14);

  // Edge-aware wide-radius local luminance field (radius: 12px) in 8 alternating taps
  for (int i = 0; i < 8; i++) {
    float angle = float(i) * 0.78539816;
    vec2 dir = vec2(cos(angle), sin(angle));
    float rad = (i % 2 == 0) ? 6.0 : 12.0;

    vec3 s = texture(u_tex, clamp(v_uv + dir * u_texelSize * rad, 0.0, 1.0)).rgb;
    float ls = getLuma(s);
    float ws = ((i % 2 == 0) ? 0.75 : 0.60) * exp((ls - centerL) * (ls - centerL) * invRange2);

    baseLSum += ls * ws;
    baseWSum += ws;

    minDark = min(minDark, min(s.r, min(s.g, s.b)));
  }
  float localBaseL = baseLSum / baseWSum;

  // Black-level dehaze: blackPoint 0.03
  float blackFloor = min(minDark, 0.03);
  vec3 dehazed = clamp((center - vec3(blackFloor)) / max(1.0 - blackFloor, 0.90), 0.0, 1.0);
  float dehazedL = getLuma(dehazed);

  // Backlit shadow recovery on edge-aware base (brightens dark faces without crossing bright walls)
  float shadowMask = 1.0 - smoothstep(0.06, 0.48, localBaseL);
  float liftedBase = mix(localBaseL, pow(max(localBaseL, 0.001), 0.68), shadowMask * 0.78);
  float hiExcess = max(liftedBase - 0.80, 0.0);
  float mappedBase = min(liftedBase, 0.80) + hiExcess * 0.72;

  // Local Contrast (Clarity amount: 0.25 at radius 12px) gated away from step edges to prevent halos
  float edgeAtten = 1.0 - smoothstep(0.10, 0.22, abs(dehazedL - localBaseL));
  float clarityDelta = clamp((dehazedL - localBaseL) * 0.25 * edgeAtten, -0.06, 0.06);
  float toneScale = mappedBase / max(localBaseL, 0.025);
  float clarityL = clamp(dehazedL * mix(1.0, toneScale, 0.85) + clarityDelta, 0.0, 1.0);
  float toneGain = clarityL / max(dehazedL, 0.015);
  vec3 toned = clamp(dehazed * mix(1.0, toneGain, 0.90), 0.0, 1.0);

  // 2. Targeted radius-1.0px Unsharp Mask (amount: 0.55) with highlight & 3x3 bounds clamping
  float blurL = 0.0;
  float wSum = 0.0;
  float minNeighborL = 1.0;
  float maxNeighborL = 0.0;
  float sigma = 1.0;
  float inv2Sigma2 = -0.5 / (sigma * sigma);

  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec2 uv = clamp(v_uv + vec2(float(dx), float(dy)) * u_texelSize, 0.0, 1.0);
      float l = getLuma(texture(u_tex, uv).rgb);
      float w = exp(float(dx * dx + dy * dy) * inv2Sigma2);
      blurL += l * w;
      wSum += w;
      minNeighborL = min(minNeighborL, l);
      maxNeighborL = max(maxNeighborL, l);
    }
  }
  blurL /= wSum;

  float detail = centerL - blurL;
  float coring = smoothstep(0.005, 0.022, abs(detail));
  // Roll off sharpening near bright highlights so white halos never form
  float hiGuard = 1.0 - smoothstep(0.75, 0.96, centerL);
  float sharpDelta = detail * 0.55 * coring * hiGuard;

  float tonedL = getLuma(toned);
  float scale = tonedL / max(centerL, 0.015);
  float minBound = minNeighborL * scale;
  float maxBound = maxNeighborL * scale;
  float targetL = clamp(tonedL + sharpDelta, min(minBound, tonedL), max(maxBound, tonedL));

  vec3 finalRgb = clamp(toned + vec3(targetL - tonedL), 0.0, 1.0);
  fragColor = vec4(finalRgb, 1.0);
}
`;

// Stage 4: Flagship Color Science Profiles (0: Pixel True, 1: Leica Cinema, 2: iPhone Vivid)
const COLOR_PROFILE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform int u_profile;
uniform float u_nightMode;
uniform float u_evAdjust;
uniform float u_warmthAdjust;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

float computeSkinMask(vec3 c) {
  float y  =  0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  float cb = -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b + 0.5;
  float cr =  0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b + 0.5;

  float mY  = smoothstep(0.10, 0.24, y) * (1.0 - smoothstep(0.88, 0.98, y));
  float mCb = smoothstep(0.34, 0.40, cb) * (1.0 - smoothstep(0.49, 0.55, cb));
  float mCr = smoothstep(0.51, 0.55, cr) * (1.0 - smoothstep(0.67, 0.73, cr));
  return clamp(mY * mCb * mCr, 0.0, 1.0);
}

vec3 applyColorProfile(vec3 c, int profile) {
  float luma = getLuma(c);
  float skinMask = computeSkinMask(c);

  if (profile == 1) {
    // Leica Cinema: rich shadows, dramatic S-curve contrast, subtle cool-shadow / warm-highlight split
    vec3 sCurve = c * c * (3.0 - 2.0 * c);
    vec3 dramatic = mix(c, sCurve, 0.38);
    // Deepen shadow toe slightly while keeping skin lifted
    float shadowToe = (1.0 - smoothstep(0.0, 0.28, luma)) * (1.0 - skinMask * 0.65);
    dramatic *= mix(1.0, 0.88, shadowToe);
    // Subtle split-tone
    float hiT = smoothstep(0.45, 0.92, luma);
    vec3 split = dramatic + mix(vec3(-0.008, 0.0, 0.012), vec3(0.015, 0.006, -0.010), hiT);
    float dLum = getLuma(split);
    vec3 graded = mix(vec3(dLum), split, mix(1.06, 0.96, skinMask));
    return clamp(graded, 0.0, 1.0);
  }

  if (profile == 2) {
    // iPhone Vivid: punchy skies & vibrancy, bright midtones, skin-protected pop
    vec3 popped = pow(max(c, vec3(0.0)), vec3(0.95));
    vec3 sCurve = popped * popped * (3.0 - 2.0 * popped);
    popped = mix(popped, sCurve, 0.24);
    float maxC = max(popped.r, max(popped.g, popped.b));
    float minC = min(popped.r, min(popped.g, popped.b));
    float sat = maxC - minC;
    float vibrance = 1.0 + (1.0 - sat) * 0.42;
    float pLum = getLuma(popped);
    vec3 vivid = mix(vec3(pLum), popped, mix(vibrance, 1.08, skinMask));
    vec3 warmSkin = vec3(vivid.r * 1.02, vivid.g * 1.005, vivid.b * 0.98);
    return clamp(mix(vivid, warmSkin, skinMask * 0.55), 0.0, 1.0);
  }

  // Profile 0: Pixel True — natural warm Indian skin tones & balanced flagship contrast
  vec3 sCurve = c * c * (3.0 - 2.0 * c);
  vec3 balanced = mix(c, sCurve, 0.20);
  float hi = max(balanced.r, max(balanced.g, balanced.b));
  if (hi > 0.80) {
    vec3 excess = max(balanced - vec3(0.80), vec3(0.0));
    balanced = min(balanced, vec3(0.80)) + excess * (1.0 - 0.28 * excess);
  }
  float bLum = getLuma(balanced);
  float maxC = max(balanced.r, max(balanced.g, balanced.b));
  float minC = min(balanced.r, min(balanced.g, balanced.b));
  float vibrance = 1.0 + (1.0 - (maxC - minC)) * mix(0.20, 0.14, u_nightMode);
  vec3 trueCol = mix(vec3(bLum), balanced, mix(vibrance, 1.04, skinMask));
  // Natural golden warmth for Indian skin tones without orange shift
  vec3 warmIndianSkin = vec3(trueCol.r * 1.022, trueCol.g * 1.006, trueCol.b * 0.978);
  return clamp(mix(trueCol, warmIndianSkin, skinMask * 0.68), 0.0, 1.0);
}

void main() {
  vec3 c = texture(u_tex, v_uv).rgb;

  if (abs(u_evAdjust) > 0.001) {
    c *= pow(2.0, u_evAdjust);
  }
  if (abs(u_warmthAdjust) > 0.001) {
    c.r *= 1.0 + u_warmthAdjust * 0.14;
    c.b *= 1.0 - u_warmthAdjust * 0.14;
  }
  c = clamp(c, 0.0, 1.0);

  fragColor = vec4(applyColorProfile(c, u_profile), 1.0);
}
`;

// Stage 5: Super-Resolution Bicubic Interpolation (Catmull-Rom) + Edge Sharpening (Capped 3.0x)
const ZOOM_UPSCALE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform vec2 u_texSize;
uniform vec2 u_texelSize;
uniform float u_zoom;

vec4 cubicWeights(float f) {
  float f2 = f * f;
  float f3 = f2 * f;
  return vec4(
    -0.5 * f + f2 - 0.5 * f3,
     1.0 - 2.5 * f2 + 1.5 * f3,
     0.5 * f + 2.0 * f2 - 1.5 * f3,
    -0.5 * f2 + 0.5 * f3
  );
}

vec3 sampleBicubic(vec2 uv) {
  vec2 pos = uv * u_texSize - 0.5;
  vec2 base = floor(pos);
  vec2 f = pos - base;

  vec4 wx = cubicWeights(f.x);
  vec4 wy = cubicWeights(f.y);

  vec3 res = vec3(0.0);
  for (int j = -1; j <= 2; j++) {
    vec3 row = vec3(0.0);
    float py = (base.y + float(j) + 0.5) * u_texelSize.y;
    for (int i = -1; i <= 2; i++) {
      float px = (base.x + float(i) + 0.5) * u_texelSize.x;
      vec3 tap = texture(u_tex, clamp(vec2(px, py), 0.0, 1.0)).rgb;
      float wxi = (i == -1) ? wx.x : ((i == 0) ? wx.y : ((i == 1) ? wx.z : wx.w));
      row += tap * wxi;
    }
    float wyj = (j == -1) ? wy.x : ((j == 0) ? wy.y : ((j == 1) ? wy.z : wy.w));
    res += row * wyj;
  }
  // Clamp Catmull-Rom negative side lobes against 2x2 neighborhood to eliminate ringing halos
  vec2 p00 = (base + 0.5) * u_texelSize;
  vec2 p11 = (base + 1.5) * u_texelSize;
  vec3 c00 = texture(u_tex, clamp(p00, 0.0, 1.0)).rgb;
  vec3 c10 = texture(u_tex, clamp(vec2(p11.x, p00.y), 0.0, 1.0)).rgb;
  vec3 c01 = texture(u_tex, clamp(vec2(p00.x, p11.y), 0.0, 1.0)).rgb;
  vec3 c11 = texture(u_tex, clamp(p11, 0.0, 1.0)).rgb;
  vec3 lo = min(min(c00, c10), min(c01, c11));
  vec3 hi = max(max(c00, c10), max(c01, c11));
  return clamp(res, lo, hi);
}

void main() {
  float zoom = clamp(u_zoom, 1.0, 3.0);
  vec2 cropUv = (v_uv - 0.5) / zoom + 0.5;

  if (zoom <= 1.01) {
    fragColor = vec4(texture(u_tex, cropUv).rgb, 1.0);
    return;
  }

  vec3 center = sampleBicubic(cropUv);
  // Targeted edge crispness after bicubic super-res upscale
  vec3 nL = sampleBicubic(cropUv - vec2(u_texelSize.x, 0.0));
  vec3 nR = sampleBicubic(cropUv + vec2(u_texelSize.x, 0.0));
  vec3 nU = sampleBicubic(cropUv + vec2(0.0, u_texelSize.y));
  vec3 nD = sampleBicubic(cropUv - vec2(0.0, u_texelSize.y));
  vec3 avg = (nL + nR + nU + nD) * 0.25;

  vec3 minC = min(center, min(min(nL, nR), min(nU, nD)));
  vec3 maxC = max(center, max(max(nL, nR), max(nU, nD)));
  float sharpAmount = 0.28 * smoothstep(1.0, 3.0, zoom);
  vec3 sharpened = clamp(center + (center - avg) * sharpAmount, minC, maxC);

  fragColor = vec4(sharpened, 1.0);
}
`;

// Stage 6: DSLR Portrait Progressive Lens Bokeh (supports zoom crop alignment)
const PORTRAIT_BOKEH_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform sampler2D u_mask;
uniform vec2 u_texelSize;
uniform float u_blurRadius;
uniform float u_zoom;

const float GOLDEN_ANGLE = 2.39996323;

vec2 maskUv(vec2 uv) {
  float zoom = clamp(u_zoom, 1.0, 3.0);
  return (uv - 0.5) / zoom + 0.5;
}

void main() {
  vec3 centerRgb = texture(u_tex, v_uv).rgb;
  float centerMask = texture(u_mask, clamp(maskUv(v_uv), 0.0, 1.0)).r;

  float bgFactor = smoothstep(0.12, 0.88, 1.0 - centerMask);
  float coc = bgFactor * u_blurRadius;

  if (coc < 0.75) {
    fragColor = vec4(centerRgb, 1.0);
    return;
  }

  vec3 accum = centerRgb;
  float wSum = 1.0;

  const int SAMPLES = 24;
  for (int i = 1; i <= SAMPLES; i++) {
    float fi = float(i);
    float r = sqrt(fi / float(SAMPLES)) * coc;
    float theta = fi * GOLDEN_ANGLE;
    vec2 offset = vec2(cos(theta), sin(theta)) * r * u_texelSize;
    vec2 uv = clamp(v_uv + offset, 0.0, 1.0);

    vec3 sampleRgb = texture(u_tex, uv).rgb;
    float sampleMask = texture(u_mask, clamp(maskUv(uv), 0.0, 1.0)).r;

    float fgReject = 1.0 - smoothstep(0.25, 0.75, sampleMask - centerMask);
    float luma = dot(sampleRgb, vec3(0.299, 0.587, 0.114));
    float specular = 1.0 + smoothstep(0.72, 0.98, luma) * 1.4;

    float w = fgReject * specular;
    accum += sampleRgb * w;
    wSum += w;
  }

  vec3 bokeh = accum / max(wSum, 1e-4);
  vec3 outRgb = mix(centerRgb, bokeh, bgFactor);
  fragColor = vec4(clamp(outRgb, 0.0, 1.0), 1.0);
}
`;

// Real-Time 640x480 Live Viewfinder Shader (supports Raw vs. Flagship split & zoom)
const LIVE_PREVIEW_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform vec2 u_texelSize;
uniform float u_zoom;
uniform int u_profile;
uniform float u_splitEnabled;
uniform float u_splitPos;
uniform float u_evAdjust;
uniform float u_warmthAdjust;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

float computeSkinMask(vec3 c) {
  float y  =  0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  float cb = -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b + 0.5;
  float cr =  0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b + 0.5;
  float mY  = smoothstep(0.10, 0.24, y) * (1.0 - smoothstep(0.88, 0.98, y));
  float mCb = smoothstep(0.34, 0.40, cb) * (1.0 - smoothstep(0.49, 0.55, cb));
  float mCr = smoothstep(0.51, 0.55, cr) * (1.0 - smoothstep(0.67, 0.73, cr));
  return clamp(mY * mCb * mCr, 0.0, 1.0);
}

void main() {
  float zoom = clamp(u_zoom, 1.0, 3.0);
  vec2 uv = (v_uv - 0.5) / zoom + 0.5;
  vec3 raw = texture(u_tex, clamp(uv, 0.0, 1.0)).rgb;

  // Left of split divider = Raw camera feed
  if (u_splitEnabled > 0.5 && v_uv.x < u_splitPos) {
    fragColor = vec4(raw, 1.0);
    return;
  }

  // Fast real-time Flagship preview: 0.03 black-point dehaze + shadow lift + 1px crispness + profile
  vec3 c = raw;
  if (abs(u_evAdjust) > 0.001) c *= pow(2.0, u_evAdjust);
  if (abs(u_warmthAdjust) > 0.001) {
    c.r *= 1.0 + u_warmthAdjust * 0.14;
    c.b *= 1.0 - u_warmthAdjust * 0.14;
  }
  c = clamp((c - vec3(0.025)) / 0.975, 0.0, 1.0);

  vec3 nL = texture(u_tex, clamp(uv - vec2(u_texelSize.x, 0.0), 0.0, 1.0)).rgb;
  vec3 nR = texture(u_tex, clamp(uv + vec2(u_texelSize.x, 0.0), 0.0, 1.0)).rgb;
  vec3 nU = texture(u_tex, clamp(uv + vec2(0.0, u_texelSize.y), 0.0, 1.0)).rgb;
  vec3 nD = texture(u_tex, clamp(uv - vec2(0.0, u_texelSize.y), 0.0, 1.0)).rgb;
  float avgL = getLuma((nL + nR + nU + nD) * 0.25);
  float cL = getLuma(c);
  float shadowMask = 1.0 - smoothstep(0.06, 0.45, cL);
  c = pow(max(c, vec3(0.0)), vec3(mix(1.0, 0.78, shadowMask)));
  c = clamp(c + vec3((cL - avgL) * 0.28), 0.0, 1.0);

  float skinMask = computeSkinMask(c);
  vec3 sCurve = c * c * (3.0 - 2.0 * c);

  if (u_profile == 1) {
    c = mix(c, sCurve, 0.34);
    c = mix(c, vec3(c.r * 1.01, c.g, c.b * 0.99), 0.5);
  } else if (u_profile == 2) {
    c = mix(c, sCurve, 0.22);
    float lum = getLuma(c);
    c = mix(vec3(lum), c, mix(1.30, 1.06, skinMask));
  } else {
    c = mix(c, sCurve, 0.18);
    float lum = getLuma(c);
    c = mix(vec3(lum), c, mix(1.14, 1.04, skinMask));
    vec3 warmSkin = vec3(c.r * 1.02, c.g * 1.005, c.b * 0.98);
    c = mix(c, warmSkin, skinMask * 0.65);
  }

  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

function compileShader(gl, type, source, label) {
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

function linkProgram(gl, vertSrc, fragSrc, label) {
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

export function profileToIndex(profileName) {
  if (profileName === 'leica') return 1;
  if (profileName === 'vivid') return 2;
  return 0; // 'pixel'
}

export class WebGLProcessor {
  constructor() {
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
      throw new Error('WebGL2 is not supported on this device/browser.');
    }

    const gl = this.gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    const isLowMem =
      (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4) ||
      /Android|Mobi/i.test(navigator.userAgent);
    // Use RGBA8 on 4GB / mobile GPUs for 2x fill-rate and half FBO VRAM
    this.hasFloatColorBuffer = !isLowMem && !!gl.getExtension('EXT_color_buffer_float');

    this.programs = {
      fusion: linkProgram(gl, VERTEX_SHADER, FUSION_FRAGMENT, 'fusion'),
      denoise: linkProgram(gl, VERTEX_SHADER, DENOISE_FRAGMENT, 'denoise'),
      claritySharpen: linkProgram(gl, VERTEX_SHADER, CLARITY_SHARPEN_FRAGMENT, 'claritySharpen'),
      colorProfile: linkProgram(gl, VERTEX_SHADER, COLOR_PROFILE_FRAGMENT, 'colorProfile'),
      zoomUpscale: linkProgram(gl, VERTEX_SHADER, ZOOM_UPSCALE_FRAGMENT, 'zoomUpscale'),
      portraitBokeh: linkProgram(gl, VERTEX_SHADER, PORTRAIT_BOKEH_FRAGMENT, 'portraitBokeh'),
    };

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
  }

  verifyShaders() {
    const gl = this.gl;
    const names = Object.keys(this.programs);
    return {
      webgl2: true,
      maxTextureSize: this.maxTextureSize,
      floatColorBuffer: this.hasFloatColorBuffer,
      programs: names.map((name) => ({
        name,
        linked: !!gl.getProgramParameter(this.programs[name], gl.LINK_STATUS),
      })),
    };
  }

  _createTextureFromSource(source) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    return tex;
  }

  _createRenderTarget(width, height) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const internalFormat = this.hasFloatColorBuffer ? gl.RGBA16F : gl.RGBA8;
    const type = this.hasFloatColorBuffer ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RGBA, type, null);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE && this.hasFloatColorBuffer) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo };
  }

  _drawQuad(prog, targetFbo, width, height) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, width, height);
    gl.useProgram(prog);
    gl.uniform1f(gl.getUniformLocation(prog, 'u_flipY'), targetFbo === null ? 1.0 : 0.0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  async processBurst(bitmaps, alignmentResult, options = {}) {
    const gl = this.gl;
    const startTime = performance.now();
    const refIndex = alignmentResult.referenceIndex ?? 0;
    const refBitmap = bitmaps[refIndex];

    const width = Math.min(refBitmap.width, this.maxTextureSize);
    const height = Math.min(refBitmap.height, this.maxTextureSize);
    const isNight = options.mode === 'night' ? 1.0 : 0.0;
    const isPortrait = options.mode === 'portrait' && !!options.portraitMask;
    const zoom = Math.max(1.0, Math.min(3.0, options.zoom ?? 1.0));
    const profileIdx = profileToIndex(options.profile ?? 'pixel');
    const jpegQuality = options.jpegQuality ?? 0.95;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    const inputTextures = [];
    const pingPong = [];
    let maskTex = null;

    try {
      // Export raw reference frame (capped at 960px for fast Before preview & Proof export)
      const rawScale = Math.min(1, 960 / Math.max(width, height));
      const rawCanvas = document.createElement('canvas');
      rawCanvas.width = Math.round(width * rawScale);
      rawCanvas.height = Math.round(height * rawScale);
      const rawCtx = rawCanvas.getContext('2d');
      const cropW = width / zoom;
      const cropH = height / zoom;
      const cropX = (width - cropW) * 0.5;
      const cropY = (height - cropH) * 0.5;
      rawCtx.drawImage(refBitmap, cropX, cropY, cropW, cropH, 0, 0, rawCanvas.width, rawCanvas.height);
      const beforeBlobPromise = new Promise((resolve) =>
        rawCanvas.toBlob((b) => resolve(b), 'image/jpeg', 0.85)
      );

      // Upload burst frames as WebGL2 textures
      const frameCount = Math.min(bitmaps.length, 6);
      for (let i = 0; i < frameCount; i++) {
        inputTextures.push(this._createTextureFromSource(bitmaps[i]));
      }

      if (isPortrait) {
        maskTex = this._createTextureFromSource(options.portraitMask);
      }

      // Immediately close all ImageBitmaps to free CPU memory on 4GB RAM devices
      for (const bmp of bitmaps) {
        try {
          bmp.close();
        } catch {
          // Ignore
        }
      }

      const rtA = this._createRenderTarget(width, height);
      const rtB = this._createRenderTarget(width, height);
      pingPong.push(rtA, rtB);

      const texelX = 1.0 / width;
      const texelY = 1.0 / height;

      // PASS 1: Mertens Exposure Fusion -> rtA
      const pFusion = this.programs.fusion;
      gl.useProgram(pFusion);
      for (let i = 0; i < 6; i++) {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, inputTextures[Math.min(i, frameCount - 1)]);
        gl.uniform1i(gl.getUniformLocation(pFusion, `u_frame${i}`), i);
      }

      const offsetsFlat = new Float32Array(12);
      const weightsFlat = new Float32Array(6);
      for (let i = 0; i < frameCount; i++) {
        const al = alignmentResult.alignments[i] || { dx: 0, dy: 0, weight: 1.0 };
        offsetsFlat[i * 2] = al.dx * texelX;
        offsetsFlat[i * 2 + 1] = al.dy * texelY;
        weightsFlat[i] = al.weight;
      }

      gl.uniform1i(gl.getUniformLocation(pFusion, 'u_frameCount'), frameCount);
      gl.uniform1i(gl.getUniformLocation(pFusion, 'u_refIndex'), Math.min(refIndex, frameCount - 1));
      gl.uniform2fv(gl.getUniformLocation(pFusion, 'u_offsets'), offsetsFlat);
      gl.uniform1fv(gl.getUniformLocation(pFusion, 'u_weights'), weightsFlat);
      gl.uniform2f(gl.getUniformLocation(pFusion, 'u_texelSize'), texelX, texelY);
      gl.uniform1f(gl.getUniformLocation(pFusion, 'u_nightMode'), isNight);
      gl.uniform1f(
        gl.getUniformLocation(pFusion, 'u_hasEvBracket'),
        options.hardwareEvBracketed === false ? 0.0 : 1.0
      );
      this._drawQuad(pFusion, rtA.fbo, width, height);

      // PASS 2: Frequency-Separated Bilateral Denoise -> rtB
      const pDenoise = this.programs.denoise;
      gl.useProgram(pDenoise);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, rtA.tex);
      gl.uniform1i(gl.getUniformLocation(pDenoise, 'u_tex'), 0);
      gl.uniform2f(gl.getUniformLocation(pDenoise, 'u_texelSize'), texelX, texelY);
      gl.uniform1f(gl.getUniformLocation(pDenoise, 'u_nightMode'), isNight);
      this._drawQuad(pDenoise, rtB.fbo, width, height);

      // PASS 3: Local Contrast (Clarity r=12px, 0.25) + Dehaze (0.03) + Unsharp (r=1.0px, 0.55) -> rtA
      const pClarity = this.programs.claritySharpen;
      gl.useProgram(pClarity);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, rtB.tex);
      gl.uniform1i(gl.getUniformLocation(pClarity, 'u_tex'), 0);
      gl.uniform2f(gl.getUniformLocation(pClarity, 'u_texelSize'), texelX, texelY);
      this._drawQuad(pClarity, rtA.fbo, width, height);

      // PASS 4: Flagship Color Science Profile -> rtB
      const pColor = this.programs.colorProfile;
      gl.useProgram(pColor);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, rtA.tex);
      gl.uniform1i(gl.getUniformLocation(pColor, 'u_tex'), 0);
      gl.uniform1i(gl.getUniformLocation(pColor, 'u_profile'), profileIdx);
      gl.uniform1f(gl.getUniformLocation(pColor, 'u_nightMode'), isNight);
      gl.uniform1f(gl.getUniformLocation(pColor, 'u_evAdjust'), options.evAdjust ?? 0.0);
      gl.uniform1f(gl.getUniformLocation(pColor, 'u_warmthAdjust'), options.warmthAdjust ?? 0.0);

      const needsZoomOrPortrait = zoom > 1.01 || isPortrait;
      if (!needsZoomOrPortrait) {
        this._drawQuad(pColor, null, width, height);
      } else {
        this._drawQuad(pColor, rtB.fbo, width, height);

        // PASS 5: Super-Resolution Bicubic Upscale & Edge Sharpening (if zoom > 1x)
        let currentTex = rtB.tex;
        let nextTarget = rtA;
        if (zoom > 1.01) {
          const pZoom = this.programs.zoomUpscale;
          gl.useProgram(pZoom);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, currentTex);
          gl.uniform1i(gl.getUniformLocation(pZoom, 'u_tex'), 0);
          gl.uniform2f(gl.getUniformLocation(pZoom, 'u_texSize'), width, height);
          gl.uniform2f(gl.getUniformLocation(pZoom, 'u_texelSize'), texelX, texelY);
          gl.uniform1f(gl.getUniformLocation(pZoom, 'u_zoom'), zoom);
          this._drawQuad(pZoom, isPortrait ? nextTarget.fbo : null, width, height);
          currentTex = nextTarget.tex;
        }

        // PASS 6: DSLR Portrait Progressive Lens Bokeh -> Screen Canvas
        if (isPortrait) {
          const pBokeh = this.programs.portraitBokeh;
          gl.useProgram(pBokeh);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, currentTex);
          gl.uniform1i(gl.getUniformLocation(pBokeh, 'u_tex'), 0);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, maskTex);
          gl.uniform1i(gl.getUniformLocation(pBokeh, 'u_mask'), 1);
          gl.uniform2f(gl.getUniformLocation(pBokeh, 'u_texelSize'), texelX, texelY);
          const blurPx = (options.blurStrength ?? 0.72) * Math.max(8, Math.min(28, width * 0.015));
          gl.uniform1f(gl.getUniformLocation(pBokeh, 'u_blurRadius'), blurPx);
          gl.uniform1f(gl.getUniformLocation(pBokeh, 'u_zoom'), zoom);
          this._drawQuad(pBokeh, null, width, height);
        }
      }

      const afterBlob = await new Promise((resolve) =>
        this.canvas.toBlob((b) => resolve(b), 'image/jpeg', jpegQuality)
      );
      const beforeBlob = await beforeBlobPromise;
      const gpuMs = Math.round(performance.now() - startTime);

      rawCanvas.width = 0;
      rawCanvas.height = 0;

      return {
        beforeBlob,
        afterBlob,
        width,
        height,
        gpuMs,
      };
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      for (const tex of inputTextures) {
        gl.deleteTexture(tex);
      }
      if (maskTex) {
        gl.deleteTexture(maskTex);
      }
      for (const rt of pingPong) {
        gl.deleteTexture(rt.tex);
        gl.deleteFramebuffer(rt.fbo);
      }
      for (const bmp of bitmaps) {
        try {
          bmp.close();
        } catch {
          // Ignore
        }
      }
    }
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    for (const prog of Object.values(this.programs)) {
      gl.deleteProgram(prog);
    }
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
  }
}

/**
 * Lightweight 640x480 WebGL2 Live Viewfinder renderer with real-time
 * Raw vs. Flagship split divider, Color Science preview, and Super-Res zoom framing.
 */
export class LiveViewfinderGL {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });

    if (!this.gl) {
      throw new Error('WebGL2 unavailable for live viewfinder.');
    }

    const gl = this.gl;
    this.program = linkProgram(gl, VERTEX_SHADER, LIVE_PREVIEW_FRAGMENT, 'livePreview');
    this.locs = {
      flipY: gl.getUniformLocation(this.program, 'u_flipY'),
      tex: gl.getUniformLocation(this.program, 'u_tex'),
      texelSize: gl.getUniformLocation(this.program, 'u_texelSize'),
      zoom: gl.getUniformLocation(this.program, 'u_zoom'),
      profile: gl.getUniformLocation(this.program, 'u_profile'),
      splitEnabled: gl.getUniformLocation(this.program, 'u_splitEnabled'),
      splitPos: gl.getUniformLocation(this.program, 'u_splitPos'),
      evAdjust: gl.getUniformLocation(this.program, 'u_evAdjust'),
      warmthAdjust: gl.getUniformLocation(this.program, 'u_warmthAdjust'),
    };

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

    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  renderFrame(sourceCanvas, { zoom = 1.0, profile = 'pixel', splitEnabled = false, splitPos = 0.5, evAdjust = 0, warmthAdjust = 0 } = {}) {
    if (!sourceCanvas) return;
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);

    gl.viewport(0, 0, w, h);
    gl.useProgram(this.program);
    gl.uniform1f(this.locs.flipY, 1.0);
    gl.uniform1i(this.locs.tex, 0);
    gl.uniform2f(this.locs.texelSize, 1.0 / w, 1.0 / h);
    gl.uniform1f(this.locs.zoom, Math.max(1.0, Math.min(3.0, zoom)));
    gl.uniform1i(this.locs.profile, profileToIndex(profile));
    gl.uniform1f(this.locs.splitEnabled, splitEnabled ? 1.0 : 0.0);
    gl.uniform1f(this.locs.splitPos, splitPos);
    gl.uniform1f(this.locs.evAdjust, evAdjust);
    gl.uniform1f(this.locs.warmthAdjust, warmthAdjust);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    gl.deleteTexture(this.texture);
    gl.deleteProgram(this.program);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
  }
}
