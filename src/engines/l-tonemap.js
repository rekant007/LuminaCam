import { COMMON_VERTEX_SHADER, linkProgram } from '../core/lumina-core.js';

/**
 * L-ToneMap Engine — Dual-Anchor Highlight & Shadow Skin Mapping
 * - Subtle black-level dehaze (0.03)
 * - Edge-aware Logarithmic Shadow Recovery: log(1 + k * luma) / log(1 + k)
 * - Highlight roll-off protection above 0.78 luminance (prevents clipping on fair skin)
 * - Adaptive shadow-detail separation between 0.08 and 0.35 luminance (preserves
 *   facial contours, eye catchlights & natural depth on deeper skin tones)
 */

const TONEMAP_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform vec2 u_texelSize;
uniform float u_lumaAvg;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

float computeMelaninSkinMask(vec3 c) {
  float y  =  0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  float cbOff = -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
  float crOff =  0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;

  float chroma = length(vec2(cbOff, crOff));
  vec2 hueDir = vec2(cbOff, crOff) / max(chroma, 1e-4);
  vec2 skinAxis = normalize(vec2(-0.62, 0.78));
  float hueAlign = dot(hueDir, skinAxis);
  float orthoDist = abs(dot(hueDir, vec2(-skinAxis.y, skinAxis.x)));

  float mY = smoothstep(0.03, 0.08, y) * (1.0 - smoothstep(0.91, 0.99, y));
  float mChroma = smoothstep(0.010, 0.030, chroma) * (1.0 - smoothstep(0.18, 0.28, chroma));
  float mHue = smoothstep(0.76, 0.92, hueAlign) * (1.0 - smoothstep(0.32, 0.62, orthoDist));
  return clamp(mY * mChroma * mHue, 0.0, 1.0);
}

void main() {
  vec3 center = texture(u_tex, v_uv).rgb;
  float centerL = getLuma(center);
  float skinMask = computeMelaninSkinMask(center);

  // 1. Edge-aware wide local luminance field & dark-channel black floor (8 alternating taps)
  float minDark = min(center.r, min(center.g, center.b));
  float baseLSum = centerL;
  float baseWSum = 1.0;
  float invRange2 = -0.5 / (0.14 * 0.14);

  for (int i = 0; i < 8; i++) {
    float angle = float(i) * 0.78539816;
    vec2 dir = vec2(cos(angle), sin(angle));
    float rad = (i % 2 == 0) ? 5.0 : 11.0;

    vec3 s = texture(u_tex, clamp(v_uv + dir * u_texelSize * rad, 0.0, 1.0)).rgb;
    float ls = getLuma(s);
    float ws = ((i % 2 == 0) ? 0.75 : 0.55) * exp((ls - centerL) * (ls - centerL) * invRange2);

    baseLSum += ls * ws;
    baseWSum += ws;
    minDark = min(minDark, min(s.r, min(s.g, s.b)));
  }
  float baseL = baseLSum / baseWSum;

  // 2. Subtle black-level dehaze (0.03 max black floor)
  float blackPoint = min(minDark, 0.03);
  vec3 dehazed = clamp((center - vec3(blackPoint)) / max(1.0 - blackPoint, 0.90), 0.0, 1.0);
  float dehazedL = getLuma(dehazed);

  // 3. Logarithmic Shadow Recovery: log(1 + k * luma) / log(1 + k)
  float dimWeight = smoothstep(0.45, 0.14, u_lumaAvg);
  float k = mix(2.8, 6.2, dimWeight);
  float logMapped = log(1.0 + k * baseL) / log(1.0 + k);

  float shadowBlend = (1.0 - smoothstep(0.10, 0.65, baseL)) * mix(0.65, 0.92, dimWeight);
  float liftedL = mix(baseL, logMapped, shadowBlend);

  // 4. Dual-Anchor Highlight Protection above 0.78 luminance (keeps bright light on fair skin unclipped)
  float hiExcess = max(liftedL - 0.78, 0.0);
  float hiShoulder = mix(1.45, 2.25, skinMask);
  float rolledL = min(liftedL, 0.78) + hiExcess / (1.0 + hiExcess * hiShoulder);

  // 5. Adaptive Shadow-Detail Separation between 0.08 and 0.35 luminance
  // Preserves facial contours, eye catchlights & natural depth on deeper skin tones
  float shadowBand = smoothstep(0.05, 0.11, baseL) * (1.0 - smoothstep(0.28, 0.40, baseL));
  float contourGain = mix(0.18, 0.36, max(skinMask, dimWeight));
  float localDetail = dehazedL - baseL;
  float contourBoost = clamp(localDetail * contourGain * shadowBand, -0.05, 0.06);

  float detailRatio = clamp(dehazedL / max(baseL, 0.025), 0.70, 1.45);
  float targetL = clamp(rolledL * detailRatio + contourBoost, 0.0, 1.0);
  float gain = targetL / max(dehazedL, 0.015);

  vec3 outRgb = clamp(dehazed * mix(1.0, gain, 0.92), 0.0, 1.0);
  fragColor = vec4(outRgb, 1.0);
}
`;

export class LToneMapEngine {
  constructor(gl) {
    this.gl = gl;
    this.program = linkProgram(gl, COMMON_VERTEX_SHADER, TONEMAP_FRAGMENT, 'L-ToneMap');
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
      engine: 'L-ToneMap',
      ms,
      detail: `dual-anchor luma=${frame.metadata.lumaAvg}`,
    });
    return frame;
  }

  dispose() {
    this.gl.deleteProgram(this.program);
  }
}
