/**
 * Fast Exposure-Invariant Luminance Block-Matching Aligner & Shake Rejection.
 * Designed for 4GB RAM devices: samples small interior patches rather than
 * copying full-resolution frames into JS memory, and normalizes per-patch
 * luminance (zero-mean, unit-variance) so bracketed EV frames align reliably.
 */

const PATCH_POSITIONS = [
  [0.5, 0.44],  // Center-upper (subject)
  [0.5, 0.56],  // Center-lower
  [0.24, 0.42], // Mid-left
  [0.76, 0.42], // Mid-right
  [0.24, 0.66], // Lower-left
  [0.76, 0.66], // Lower-right
  [0.34, 0.28], // Upper-left
  [0.66, 0.28], // Upper-right
  [0.5, 0.72],  // Bottom-center
];

function extractNormalizedPatch(ctx, bitmap, cx, cy, winW, searchR, sampleScale) {
  const fullWin = winW + searchR * 2;
  const srcSize = Math.round(fullWin * sampleScale);
  const sx = Math.max(0, Math.min(bitmap.width - srcSize, Math.round(cx - srcSize / 2)));
  const sy = Math.max(0, Math.min(bitmap.height - srcSize, Math.round(cy - srcSize / 2)));

  ctx.clearRect(0, 0, fullWin, fullWin);
  ctx.drawImage(bitmap, sx, sy, srcSize, srcSize, 0, 0, fullWin, fullWin);
  const { data } = ctx.getImageData(0, 0, fullWin, fullWin);

  const count = fullWin * fullWin;
  const luma = new Float32Array(count);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const idx = i * 4;
    const y = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    luma[i] = y;
    sum += y;
  }

  const mean = sum / count;
  let varSum = 0;
  let gxEnergy = 0;
  let gyEnergy = 0;
  for (let i = 0; i < count; i++) {
    const d = luma[i] - mean;
    luma[i] = d;
    varSum += d * d;
  }

  // Measure X and Y gradient energy separately so 1D horizons/gradients are rejected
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

  // Coarse search (step 2) then fine search around winner for speed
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

  // Refine at full patch density in a 3x3 window around the coarse minimum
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

  // Parabolic sub-pixel refinement if interior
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

/**
 * Aligns a burst of ImageBitmaps against the reference frame.
 * @param {ImageBitmap[]} bitmaps
 * @param {{ maxShift?: number, referenceIndex?: number }} options
 * @returns {{ referenceIndex: number, alignments: Array<{ dx: number, dy: number, weight: number, mad: number, rejected: boolean }> }}
 */
export function alignFrames(bitmaps, options = {}) {
  const count = bitmaps.length;
  const maxShift = options.maxShift ?? 15;
  const referenceIndex = options.referenceIndex ?? Math.floor(count / 2);

  if (count === 0) {
    return { referenceIndex: 0, alignments: [] };
  }
  if (count === 1) {
    return {
      referenceIndex: 0,
      alignments: [{ dx: 0, dy: 0, weight: 1.0, mad: 0, rejected: false }],
    };
  }

  const width = bitmaps[referenceIndex].width;
  const height = bitmaps[referenceIndex].height;
  const maxDim = Math.max(width, height);

  // Sample 1:1 up to ~1800px, 1:2 above that so +/-15px fits in a small patch
  const sampleScale = maxDim > 1800 ? 2 : 1;
  const searchR = Math.ceil(maxShift / sampleScale);
  const winW = 48;
  const fullWin = winW + searchR * 2;

  const canvas = document.createElement('canvas');
  canvas.width = fullWin;
  canvas.height = fullWin;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Extract reference patches and keep only true 2D-textured anchor blocks
  const allPatches = PATCH_POSITIONS.map(([rx, ry]) => {
    const cx = width * rx;
    const cy = height * ry;
    return {
      cx,
      cy,
      patch: extractNormalizedPatch(ctx, bitmaps[referenceIndex], cx, cy, winW, searchR, sampleScale),
    };
  });

  let refPatches = allPatches
    .filter((item) => item.patch.std > 3.0 && item.patch.cornerScore > 1.2)
    .sort((a, b) => b.patch.cornerScore - a.patch.cornerScore)
    .slice(0, 5);

  if (refPatches.length === 0) {
    refPatches = allPatches
      .filter((item) => item.patch.std > 2.5)
      .sort((a, b) => b.patch.cornerScore - a.patch.cornerScore)
      .slice(0, 3);
  }

  // Fallback to center patch even if low-contrast
  if (refPatches.length === 0) {
    refPatches.push(allPatches[0]);
  }

  const alignments = bitmaps.map((bitmap, idx) => {
    if (idx === referenceIndex) {
      return { dx: 0, dy: 0, weight: 1.0, mad: 0, rejected: false };
    }

    const dxs = [];
    const dys = [];
    const mads = [];

    for (const refItem of refPatches) {
      const curPatch = extractNormalizedPatch(
        ctx,
        bitmap,
        refItem.cx,
        refItem.cy,
        winW,
        searchR,
        sampleScale
      );
      if (curPatch.std <= 2.0) continue;
      const match = matchPatch(refItem.patch, curPatch);
      dxs.push(match.dx * sampleScale);
      dys.push(match.dy * sampleScale);
      mads.push(match.mad);
    }

    if (dxs.length === 0) {
      return { dx: 0, dy: 0, weight: 0.85, mad: 0.5, rejected: false };
    }

    const medDx = Math.max(-maxShift, Math.min(maxShift, median(dxs)));
    const medDy = Math.max(-maxShift, Math.min(maxShift, median(dys)));
    const medMad = median(mads);

    // Reject severely shaken frames whose residual normalized MAD exceeds threshold
    // Typical aligned bracketed frame MAD is ~0.18 - 0.75; > 1.35 indicates severe blur/shake
    const rejected = medMad > 1.35;
    const weight = rejected ? 0.0 : Math.max(0.25, Math.min(1.0, 1.25 - medMad * 0.65));

    return {
      dx: Number(medDx.toFixed(2)),
      dy: Number(medDy.toFixed(2)),
      weight: Number(weight.toFixed(3)),
      mad: Number(medMad.toFixed(3)),
      rejected,
    };
  });

  // Release temporary scratch canvas
  canvas.width = 0;
  canvas.height = 0;

  return { referenceIndex, alignments };
}
