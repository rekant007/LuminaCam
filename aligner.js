/**
 * Ultra-Fast Luminance Block-Matching Aligner & Shake Rejection (<15ms).
 * Draws each frame ONCE onto a compact proxy canvas (1 getImageData per frame
 * instead of 20+ readbacks) and runs 2D-corner-filtered normalized SAD matching
 * with parabolic sub-pixel refinement up to +/-15px.
 */

const PATCH_POSITIONS = [
  [0.5, 0.44],
  [0.5, 0.56],
  [0.24, 0.42],
  [0.76, 0.42],
  [0.24, 0.66],
  [0.76, 0.66],
  [0.34, 0.28],
  [0.66, 0.28],
  [0.5, 0.72],
];

function extractLumaAndAwb(ctx, bitmap, proxyW, proxyH) {
  ctx.clearRect(0, 0, proxyW, proxyH);
  ctx.drawImage(bitmap, 0, 0, proxyW, proxyH);
  const { data } = ctx.getImageData(0, 0, proxyW, proxyH);
  const count = proxyW * proxyH;
  const luma = new Float32Array(count);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let valid = 0;
  for (let i = 0; i < count; i++) {
    const idx = i * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    luma[i] = y;
    if (y > 28 && y < 228) {
      sumR += r;
      sumG += g;
      sumB += b;
      valid++;
    }
  }
  let awbR = 1.0;
  let awbB = 1.0;
  if (valid > 64 && sumR > 0 && sumG > 0 && sumB > 0) {
    // 45% Gray-World cast neutralization clamped safely so natural warm/cool scenes stay authentic
    awbR = Math.max(0.90, Math.min(1.12, 1.0 + (sumG / sumR - 1.0) * 0.45));
    awbB = Math.max(0.90, Math.min(1.12, 1.0 + (sumG / sumB - 1.0) * 0.45));
  }
  return { luma, awbGain: [Number(awbR.toFixed(3)), 1.0, Number(awbB.toFixed(3))] };
}

function sliceNormalizedPatch(buf, bw, bh, cx, cy, winW, searchR) {
  const fullWin = winW + searchR * 2;
  const x0 = Math.max(0, Math.min(bw - fullWin, Math.round(cx - fullWin * 0.5)));
  const y0 = Math.max(0, Math.min(bh - fullWin, Math.round(cy - fullWin * 0.5)));

  const count = fullWin * fullWin;
  const luma = new Float32Array(count);
  let sum = 0;
  for (let y = 0; y < fullWin; y++) {
    const srcRow = (y0 + y) * bw + x0;
    const dstRow = y * fullWin;
    for (let x = 0; x < fullWin; x++) {
      const v = buf[srcRow + x];
      luma[dstRow + x] = v;
      sum += v;
    }
  }

  const mean = sum / count;
  let varSum = 0;
  for (let i = 0; i < count; i++) {
    const d = luma[i] - mean;
    luma[i] = d;
    varSum += d * d;
  }

  let gxEnergy = 0;
  let gyEnergy = 0;
  for (let y = 1; y < fullWin - 1; y++) {
    const row = y * fullWin;
    for (let x = 1; x < fullWin - 1; x++) {
      gxEnergy += Math.abs(luma[row + x + 1] - luma[row + x - 1]);
      gyEnergy += Math.abs(luma[row + fullWin + x] - luma[row - fullWin + x]);
    }
  }

  const std = Math.sqrt(varSum / count);
  const norm = std > 2.5 ? 1 / std : 0;
  if (norm > 0) {
    for (let i = 0; i < count; i++) {
      luma[i] *= norm;
    }
  }

  return {
    luma,
    fullWin,
    winW,
    searchR,
    std,
    cornerScore: Math.min(gxEnergy, gyEnergy) / count,
  };
}

function matchPatch(refPatch, curPatch) {
  const { luma: ref, fullWin, winW, searchR } = refPatch;
  const { luma: cur } = curPatch;
  const gridSize = searchR * 2 + 1;
  const scores = new Float32Array(gridSize * gridSize);

  let bestSad = Infinity;
  let bestDx = 0;
  let bestDy = 0;
  let bestIdx = 0;

  for (let dy = -searchR; dy <= searchR; dy++) {
    for (let dx = -searchR; dx <= searchR; dx++) {
      let sad = 0;
      for (let py = searchR; py < searchR + winW; py += 2) {
        const refRow = py * fullWin;
        const curRow = (py + dy) * fullWin + dx;
        for (let px = searchR; px < searchR + winW; px += 2) {
          sad += Math.abs(ref[refRow + px] - cur[curRow + px]);
        }
      }
      const idx = (dy + searchR) * gridSize + (dx + searchR);
      scores[idx] = sad;
      if (sad < bestSad) {
        bestSad = sad;
        bestDx = dx;
        bestDy = dy;
        bestIdx = idx;
      }
    }
  }

  let refinedSad = Infinity;
  let refDx = bestDx;
  let refDy = bestDy;
  const samples = winW * winW;

  for (let dy = Math.max(-searchR, bestDy - 1); dy <= Math.min(searchR, bestDy + 1); dy++) {
    for (let dx = Math.max(-searchR, bestDx - 1); dx <= Math.min(searchR, bestDx + 1); dx++) {
      let sad = 0;
      for (let py = searchR; py < searchR + winW; py++) {
        const refRow = py * fullWin;
        const curRow = (py + dy) * fullWin + dx;
        for (let px = searchR; px < searchR + winW; px++) {
          sad += Math.abs(ref[refRow + px] - cur[curRow + px]);
        }
      }
      const idx = (dy + searchR) * gridSize + (dx + searchR);
      scores[idx] = sad;
      if (sad < refinedSad) {
        refinedSad = sad;
        refDx = dx;
        refDy = dy;
        bestIdx = idx;
      }
    }
  }

  let subDx = refDx;
  let subDy = refDy;
  if (refDx > -searchR && refDx < searchR) {
    const left = scores[bestIdx - 1];
    const mid = scores[bestIdx];
    const right = scores[bestIdx + 1];
    const denom = 2 * (left - 2 * mid + right);
    if (denom > 1e-4) {
      subDx += Math.max(-0.5, Math.min(0.5, (left - right) / denom));
    }
  }
  if (refDy > -searchR && refDy < searchR) {
    const up = scores[bestIdx - gridSize];
    const mid = scores[bestIdx];
    const down = scores[bestIdx + gridSize];
    const denom = 2 * (up - 2 * mid + down);
    if (denom > 1e-4) {
      subDy += Math.max(-0.5, Math.min(0.5, (up - down) / denom));
    }
  }

  return {
    dx: subDx,
    dy: subDy,
    mad: refinedSad / samples,
  };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function computeSharpness(buf, w, h, mean) {
  let grad = 0;
  let samples = 0;
  const xStart = Math.floor(w * 0.15);
  const xEnd = Math.floor(w * 0.85);
  const yStart = Math.floor(h * 0.15);
  const yEnd = Math.floor(h * 0.85);
  for (let y = yStart; y < yEnd; y += 2) {
    const row = y * w;
    for (let x = xStart; x < xEnd; x += 2) {
      const gx = Math.abs(buf[row + x + 1] - buf[row + x - 1]);
      const gy = Math.abs(buf[row + w + x] - buf[row - w + x]);
      grad += gx + gy;
      samples++;
    }
  }
  return grad / (Math.max(1, samples) * Math.max(14, mean));
}

export function alignFrames(bitmaps, options = {}) {
  const count = bitmaps.length;
  const maxShift = options.maxShift ?? 48;

  if (count === 0) return { referenceIndex: 0, avgSceneLuma: 0.5, alignments: [] };
  if (count === 1) {
    return {
      referenceIndex: 0,
      avgSceneLuma: 0.5,
      alignments: [{ dx: 0, dy: 0, weight: 1.0, evRatio: 1.0, mad: 0, rejected: false }],
    };
  }

  const width = bitmaps[0].width;
  const height = bitmaps[0].height;
  const maxDim = Math.max(width, height);

  // Single compact proxy downscale (max 320px): 1 getImageData readback per frame
  const proxyScale = Math.max(1, maxDim / 320);
  const proxyW = Math.max(64, Math.round(width / proxyScale));
  const proxyH = Math.max(64, Math.round(height / proxyScale));
  const searchR = Math.max(4, Math.min(Math.floor(Math.min(proxyW, proxyH) * 0.22), Math.ceil(maxShift / proxyScale)));
  const winW = Math.min(28, Math.floor(Math.min(proxyW, proxyH) * 0.35));

  const canvas = document.createElement('canvas');
  canvas.width = proxyW;
  canvas.height = proxyH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const extracted = bitmaps.map((bmp) => extractLumaAndAwb(ctx, bmp, proxyW, proxyH));
  const lumaBuffers = extracted.map((e) => e.luma);
  canvas.width = 0;
  canvas.height = 0;

  const meanOf = (buf) => {
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i];
    return s / Math.max(1, buf.length);
  };
  const means = lumaBuffers.map(meanOf);
  const sharpnesses = lumaBuffers.map((buf, idx) => computeSharpness(buf, proxyW, proxyH, means[idx]));

  // Lucky Imaging: choose the sharpest frame when exposures are similar, or keep middle EV unless clearly soft
  const midIdx = Math.floor(count / 2);
  let referenceIndex = options.referenceIndex ?? midIdx;
  if (options.referenceIndex === undefined) {
    const minMean = Math.max(1, Math.min(...means));
    const maxMean = Math.max(...means);
    const sameExposure = maxMean / minMean < 1.25;
    if (sameExposure) {
      let bestSharp = -1;
      for (let i = 0; i < count; i++) {
        if (sharpnesses[i] > bestSharp) {
          bestSharp = sharpnesses[i];
          referenceIndex = i;
        }
      }
    }
  }

  const refMean = Math.max(8, means[referenceIndex]);
  const refSharp = Math.max(0.01, sharpnesses[referenceIndex]);

  const refBuf = lumaBuffers[referenceIndex];
  const allPatches = PATCH_POSITIONS.map(([rx, ry]) => {
    const cx = proxyW * rx;
    const cy = proxyH * ry;
    return {
      cx,
      cy,
      patch: sliceNormalizedPatch(refBuf, proxyW, proxyH, cx, cy, winW, searchR),
    };
  });

  let refPatches = allPatches
    .filter((item) => item.patch.std > 3.0 && item.patch.cornerScore > 1.2)
    .sort((a, b) => b.patch.cornerScore - a.patch.cornerScore)
    .slice(0, 4);

  if (refPatches.length === 0) {
    refPatches = allPatches
      .filter((item) => item.patch.std > 2.5)
      .sort((a, b) => b.patch.cornerScore - a.patch.cornerScore)
      .slice(0, 3);
  }
  if (refPatches.length === 0) refPatches.push(allPatches[0]);

  const alignments = bitmaps.map((_, idx) => {
    if (idx === referenceIndex) {
      return { dx: 0, dy: 0, weight: 1.0, evRatio: 1.0, mad: 0, rejected: false };
    }

    const evRatio = Math.max(0.25, Math.min(3.5, means[idx] / refMean));
    const curBuf = lumaBuffers[idx];
    const dxs = [];
    const dys = [];
    const mads = [];

    for (const refItem of refPatches) {
      const curPatch = sliceNormalizedPatch(
        curBuf,
        proxyW,
        proxyH,
        refItem.cx,
        refItem.cy,
        winW,
        searchR
      );
      if (curPatch.std <= 2.0) continue;
      const match = matchPatch(refItem.patch, curPatch);
      dxs.push(match.dx * proxyScale);
      dys.push(match.dy * proxyScale);
      mads.push(match.mad);
    }

    if (dxs.length === 0) {
      return { dx: 0, dy: 0, weight: 0.85, evRatio, mad: 0.5, rejected: false };
    }

    const medDx = Math.max(-maxShift, Math.min(maxShift, median(dxs)));
    const medDy = Math.max(-maxShift, Math.min(maxShift, median(dys)));
    const medMad = median(mads);
    const sharpRatio = Math.max(0.35, Math.min(1.15, sharpnesses[idx] / refSharp));
    const rejected = medMad > 1.25 || sharpRatio < 0.55;
    const weight = rejected
      ? 0.0
      : Math.max(0.2, Math.min(1.0, (1.25 - medMad * 0.65) * sharpRatio));

    return {
      dx: Number(medDx.toFixed(2)),
      dy: Number(medDy.toFixed(2)),
      weight: Number(weight.toFixed(3)),
      evRatio: Number(evRatio.toFixed(3)),
      mad: Number(medMad.toFixed(3)),
      rejected,
    };
  });

  return {
    referenceIndex,
    avgSceneLuma: Number((refMean / 255).toFixed(3)),
    awbGain: extracted[referenceIndex].awbGain,
    alignments,
  };
}
