import { COMMON_VERTEX_SHADER, linkProgram } from '../core/lumina-core.js';

/**
 * L-TrueColor Engine — Universal Melanin-Aware Color Science (Real Tone)
 * - Luminance-normalized YCbCr skin-hue ellipse detection across fair, olive,
 *   medium-brown, and deep dark skin tones.
 * - Red-orange saturation roll-off on fair/olive skin (prevents orange/yellow cast).
 * - Warm red-amber undertone preservation on deep skin (prevents chalky/grey cast).
 * - Universal skin protection across Lumina Natural, Lumina Cinema, and Lumina Pop.
 */

const TRUECOLOR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform vec3 u_awbGain;
uniform int u_profile;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

// Melanin-aware normalized YCbCr skin-hue ellipse across all brightness levels
float computeMelaninSkinMask(vec3 c) {
  float y  =  0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  float cbOff = -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
  float crOff =  0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;

  float chroma = length(vec2(cbOff, crOff));
  vec2 hueDir = vec2(cbOff, crOff) / max(chroma, 1e-4);

  // Oriented skin ellipse axis in centered (Cb, Cr) space: covers fair -> deep melanin hues
  vec2 skinAxis = normalize(vec2(-0.62, 0.78));
  float hueAlign = dot(hueDir, skinAxis);
  vec2 orthoAxis = vec2(-skinAxis.y, skinAxis.x);
  float orthoDist = abs(dot(hueDir, orthoAxis));

  float mY = smoothstep(0.03, 0.08, y) * (1.0 - smoothstep(0.91, 0.99, y));
  float mChroma = smoothstep(0.010, 0.030, chroma) * (1.0 - smoothstep(0.18, 0.28, chroma));
  float mHue = smoothstep(0.76, 0.92, hueAlign) * (1.0 - smoothstep(0.32, 0.62, orthoDist));

  return clamp(mY * mChroma * mHue, 0.0, 1.0);
}

// Melanin-aware Real Tone adjustment preserving authentic undertones across all skin tones
vec3 applyRealToneSkin(vec3 c) {
  float lum = getLuma(c);
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float sat = maxC - minC;

  // 1. Fair / olive skin protection: gentle red-orange saturation roll-off
  float lightWeight = smoothstep(0.45, 0.80, lum);
  float orangeExcess = smoothstep(0.14, 0.36, sat);
  float rollOff = 1.0 - 0.22 * lightWeight * orangeExcess;
  vec3 rolled = mix(vec3(lum), c, rollOff);

  // 2. Deep dark skin protection: preserve warm red-amber undertones & suppress chalky grey cast
  float deepWeight = 1.0 - smoothstep(0.10, 0.38, lum);
  vec3 amberBalanced = vec3(rolled.r * 1.030, rolled.g * 1.005, rolled.b * 0.962);

  // 3. Medium-brown skin: balanced natural warmth
  vec3 mediumBalanced = vec3(rolled.r * 1.014, rolled.g * 1.004, rolled.b * 0.985);

  vec3 skinTarget = mix(mediumBalanced, amberBalanced, deepWeight);
  skinTarget = mix(skinTarget, rolled, lightWeight * 0.65);
  return clamp(skinTarget, 0.0, 1.0);
}

void main() {
  vec3 raw = texture(u_tex, v_uv).rgb;

  // 1. Gray-World auto white balance correction
  vec3 c = clamp(raw * u_awbGain, 0.0, 1.0);
  float skinMask = computeMelaninSkinMask(c);

  // 2. Compute protected melanin-aware skin reference from AWB-corrected input
  vec3 realToneSkin = applyRealToneSkin(c);

  // 3. Signature 3x3 color matrix profiles applied universally with skin-tone protection
  vec3 gradedBg;
  if (u_profile == 1) {
    // Lumina Cinema: cool-shadow / warm-highlight matrix + filmic contrast
    mat3 cinemaMat = mat3(
      1.04, -0.02, -0.01,
     -0.01,  1.01,  0.00,
     -0.02,  0.01,  1.02
    );
    vec3 m = clamp(cinemaMat * c, 0.0, 1.0);
    float lum = getLuma(m);
    float hiT = smoothstep(0.42, 0.90, lum);
    m += mix(vec3(-0.006, 0.0, 0.010), vec3(0.014, 0.005, -0.010), hiT);
    vec3 sCurve = m * m * (3.0 - 2.0 * m);
    gradedBg = clamp(mix(m, sCurve, 0.24), 0.0, 1.0);
    // Keep subtle 18% Cinema mood harmony on skin while protecting authentic tones
    realToneSkin = mix(realToneSkin, gradedBg, 0.18);
  } else if (u_profile == 2) {
    // Lumina Pop: punchy skies & foliage matrix
    mat3 popMat = mat3(
      1.06, -0.03, -0.02,
     -0.02,  1.05, -0.02,
     -0.02, -0.02,  1.07
    );
    vec3 m = clamp(popMat * c, 0.0, 1.0);
    float lum = getLuma(m);
    float sat = max(m.r, max(m.g, m.b)) - min(m.r, min(m.g, m.b));
    float vib = 1.0 + (1.0 - sat) * 0.28;
    gradedBg = clamp(mix(vec3(lum), m, vib), 0.0, 1.0);
  } else {
    // Lumina Natural: clean balanced matrix
    mat3 naturalMat = mat3(
      1.03, -0.02, -0.01,
     -0.01,  1.01,  0.00,
     -0.01,  0.00,  1.01
    );
    vec3 m = clamp(naturalMat * c, 0.0, 1.0);
    float lum = getLuma(m);
    float sat = max(m.r, max(m.g, m.b)) - min(m.r, min(m.g, m.b));
    float vib = 1.0 + (1.0 - sat) * 0.14;
    gradedBg = clamp(mix(vec3(lum), m, vib), 0.0, 1.0);
  }

  // Universal Melanin-Aware blend: full profile mood on scene, protected Real Tone on skin
  vec3 finalRgb = mix(gradedBg, realToneSkin, skinMask * 0.86);
  fragColor = vec4(clamp(finalRgb, 0.0, 1.0), 1.0);
}
`;

export function profileNameToId(name) {
  if (name === 'cinema') return 1;
  if (name === 'pop') return 2;
  return 0; // 'natural'
}

export class LTrueColorEngine {
  constructor(gl) {
    this.gl = gl;
    this.program = linkProgram(gl, COMMON_VERTEX_SHADER, TRUECOLOR_FRAGMENT, 'L-TrueColor');
    this.locs = {
      tex: gl.getUniformLocation(this.program, 'u_tex'),
      awbGain: gl.getUniformLocation(this.program, 'u_awbGain'),
      profile: gl.getUniformLocation(this.program, 'u_profile'),
    };
  }

  isLinked() {
    return !!this.gl.getProgramParameter(this.program, this.gl.LINK_STATUS);
  }

  run(core, frame, targetRT, { profile = 'natural' } = {}) {
    const gl = this.gl;
    const t0 = performance.now();

    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, frame.texture);
    gl.uniform1i(this.locs.tex, 0);
    const [r, g, b] = frame.metadata.awbGain || [1.0, 1.0, 1.0];
    gl.uniform3f(this.locs.awbGain, r, g, b);
    gl.uniform1i(this.locs.profile, profileNameToId(profile));

    core.drawQuad(this.program, targetRT ? targetRT.fbo : null, frame.width, frame.height);
    gl.finish();

    const ms = Math.round((performance.now() - t0) * 10) / 10;
    if (targetRT) frame.texture = targetRT.tex;
    frame.metadata.processingLog.push({
      engine: 'L-TrueColor',
      ms,
      detail: `${profile} (melanin-aware)`,
    });
    return frame;
  }

  dispose() {
    this.gl.deleteProgram(this.program);
  }
}
