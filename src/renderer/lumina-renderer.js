/**
 * Lumina Renderer & Quality Validator (Sprint 01)
 * - Computes Before vs. After Quality Metrics:
 *     1. Edge Sharpness Score (Laplacian variance: Raw vs. Processed)
 *     2. Highlight (>250) & Shadow (<8) Clipping %
 *     3. Total & Per-Engine GPU Latency (ms)
 * - Exports Before & Full-Res After (95% JPEG) blobs, closes temporary ImageBitmaps immediately.
 * - Generates Side-by-Side Proof JPEGs with embedded numerical validation report.
 */

function analyzeSource(source, pw, ph) {
  const c = document.createElement('canvas');
  c.width = pw;
  c.height = ph;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, pw, ph);
  const { data } = ctx.getImageData(0, 0, pw, ph);
  c.width = 0;
  c.height = 0;

  const n = pw * ph;
  const luma = new Float32Array(n);
  let hiClip = 0;
  let shClip = 0;

  for (let i = 0; i < n; i++) {
    const idx = i * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    luma[i] = y;
    if (y > 250 || (r > 252 && g > 252 && b > 252)) hiClip++;
    if (y < 8) shClip++;
  }

  // Laplacian variance edge sharpness score
  let lapSum = 0;
  let lapSqSum = 0;
  let count = 0;
  for (let y = 1; y < ph - 1; y++) {
    const row = y * pw;
    for (let x = 1; x < pw - 1; x++) {
      const lap =
        4 * luma[row + x] -
        luma[row + x - 1] -
        luma[row + x + 1] -
        luma[row - pw + x] -
        luma[row + pw + x];
      lapSum += lap;
      lapSqSum += lap * lap;
      count++;
    }
  }
  const meanLap = lapSum / Math.max(1, count);
  const sharpness = Math.max(0, lapSqSum / Math.max(1, count) - meanLap * meanLap);

  return {
    sharpness: Number(sharpness.toFixed(1)),
    highlightClipPct: Number(((hiClip / n) * 100).toFixed(2)),
    shadowClipPct: Number(((shClip / n) * 100).toFixed(2)),
  };
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export class LuminaRenderer {
  async validateAndExport(frame, outputCanvas, { jpegQuality = 0.95 } = {}) {
    const { width, height, originalBitmap, metadata } = frame;

    try {
      // 1. Objective Before vs. After quality metrics on lightweight 256px proxies
      const pw = 256;
      const ph = Math.max(64, Math.round((height / width) * pw));
      const beforeMetrics = analyzeSource(originalBitmap, pw, ph);
      const afterMetrics = analyzeSource(outputCanvas, pw, ph);

      const sharpnessDeltaPct =
        beforeMetrics.sharpness > 0.1
          ? Math.round(((afterMetrics.sharpness - beforeMetrics.sharpness) / beforeMetrics.sharpness) * 100)
          : 0;

      const totalMs = Number(
        metadata.processingLog.reduce((acc, item) => acc + item.ms, 0).toFixed(1)
      );

      // 2. Encode Before (960px max preview) and Full-Res After (0.95 JPEG)
      const rawScale = Math.min(1, 960 / Math.max(width, height));
      const rawCanvas = document.createElement('canvas');
      rawCanvas.width = Math.round(width * rawScale);
      rawCanvas.height = Math.round(height * rawScale);
      rawCanvas.getContext('2d', { alpha: false }).drawImage(
        originalBitmap,
        0,
        0,
        rawCanvas.width,
        rawCanvas.height
      );

      const [beforeBlob, afterBlob] = await Promise.all([
        new Promise((resolve) => rawCanvas.toBlob((b) => resolve(b), 'image/jpeg', 0.88)),
        new Promise((resolve) => outputCanvas.toBlob((b) => resolve(b), 'image/jpeg', jpegQuality)),
      ]);

      rawCanvas.width = 0;
      rawCanvas.height = 0;

      return {
        width,
        height,
        beforeBlob,
        afterBlob,
        processingLog: metadata.processingLog,
        totalMs,
        metrics: {
          rawSharpness: beforeMetrics.sharpness,
          processedSharpness: afterMetrics.sharpness,
          sharpnessDeltaPct,
          rawHighlightClipPct: beforeMetrics.highlightClipPct,
          processedHighlightClipPct: afterMetrics.highlightClipPct,
          rawShadowClipPct: beforeMetrics.shadowClipPct,
          processedShadowClipPct: afterMetrics.shadowClipPct,
        },
      };
    } finally {
      // Immediately dispose temporary ImageBitmap to keep 4GB RAM devices clean
      try {
        originalBitmap?.close();
      } catch {
        // Ignore if already closed
      }
      frame.originalBitmap = null;
    }
  }

  async validateRemoteResult(refBitmap, remoteResult) {
    const afterBitmap = await createImageBitmap(remoteResult.afterBlob);
    try {
      const width = afterBitmap.width;
      const height = afterBitmap.height;
      const pw = 256;
      const ph = Math.max(64, Math.round((height / width) * pw));

      const beforeMetrics = analyzeSource(refBitmap, pw, ph);
      const afterMetrics = analyzeSource(afterBitmap, pw, ph);
      const sharpnessDeltaPct =
        beforeMetrics.sharpness > 0.1
          ? Math.round(((afterMetrics.sharpness - beforeMetrics.sharpness) / beforeMetrics.sharpness) * 100)
          : 0;

      const rawScale = Math.min(1, 960 / Math.max(refBitmap.width, refBitmap.height));
      const rawCanvas = document.createElement('canvas');
      rawCanvas.width = Math.round(refBitmap.width * rawScale);
      rawCanvas.height = Math.round(refBitmap.height * rawScale);
      rawCanvas.getContext('2d', { alpha: false }).drawImage(
        refBitmap,
        0,
        0,
        rawCanvas.width,
        rawCanvas.height
      );
      const beforeBlob = await new Promise((resolve) =>
        rawCanvas.toBlob((b) => resolve(b), 'image/jpeg', 0.88)
      );
      rawCanvas.width = 0;
      rawCanvas.height = 0;

      return {
        width,
        height,
        beforeBlob,
        afterBlob: remoteResult.afterBlob,
        processingLog: remoteResult.processingLog,
        totalMs: remoteResult.totalMs,
        source: 'python-backend',
        framesUsed: remoteResult.framesUsed,
        metrics: {
          rawSharpness: beforeMetrics.sharpness,
          processedSharpness: afterMetrics.sharpness,
          sharpnessDeltaPct,
          rawHighlightClipPct: beforeMetrics.highlightClipPct,
          processedHighlightClipPct: afterMetrics.highlightClipPct,
          rawShadowClipPct: beforeMetrics.shadowClipPct,
          processedShadowClipPct: afterMetrics.shadowClipPct,
        },
      };
    } finally {
      try {
        afterBitmap.close();
      } catch {
        // Ignore
      }
    }
  }

  saveFullResJpeg(result, profile = 'natural') {
    if (!result?.afterBlob) return;
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    triggerDownload(result.afterBlob, `lumina-${profile}-${ts}.jpg`);
  }

  async saveSideBySideProof(result, profile = 'natural') {
    if (!result) return;
    const { beforeUrl, afterUrl, width, height, totalMs, metrics } = result;
    const loadImg = (src) =>
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
      });

    const [bImg, aImg] = await Promise.all([loadImg(beforeUrl), loadImg(afterUrl)]);
    const panelW = Math.min(width, 1440);
    const panelH = Math.round((panelW / width) * height);
    const headerH = Math.max(58, Math.round(panelH * 0.08));
    const gap = 8;

    // 1x pixel scaling (ignores devicePixelRatio)
    const canvas = document.createElement('canvas');
    canvas.width = panelW * 2 + gap;
    canvas.height = panelH + headerH;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = '#f5f7fb';
    ctx.font = `700 ${Math.round(headerH * 0.36)}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    const deltaSign = metrics.sharpnessDeltaPct >= 0 ? '+' : '';
    ctx.fillText(
      `Lumina Sprint 01 (${profile}) • ${totalMs}ms • Sharpness ${deltaSign}${metrics.sharpnessDeltaPct}% • HiClip ${metrics.rawHighlightClipPct}%→${metrics.processedHighlightClipPct}%`,
      16,
      headerH * 0.5
    );

    ctx.drawImage(bImg, 0, headerH, panelW, panelH);
    ctx.drawImage(aImg, panelW + gap, headerH, panelW, panelH);

    const drawPill = (x, y, text, color) => {
      ctx.font = `700 ${Math.max(18, Math.round(panelW * 0.024))}px system-ui, sans-serif`;
      const tw = ctx.measureText(text).width + 24;
      const ph = Math.max(34, Math.round(panelW * 0.044));
      ctx.fillStyle = 'rgba(0,0,0,0.85)';
      ctx.beginPath();
      ctx.roundRect(x, y, tw, ph, ph / 2);
      ctx.fill();
      ctx.fillStyle = color;
      ctx.fillText(text, x + 12, y + ph / 2);
    };

    drawPill(16, headerH + 16, 'BEFORE • Raw Sensor', '#cbd5e1');
    drawPill(panelW + gap + 16, headerH + 16, 'AFTER • Lumina Engine', '#38bdf8');

    const proofBlob = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.94)
    );
    canvas.width = 0;
    canvas.height = 0;

    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    triggerDownload(proofBlob, `lumina-proof-${ts}.jpg`);
  }
}
