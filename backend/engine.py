"""
Fidelity-First Computational Photography Engine (OpenCV + NumPy).
No generative AI: preserves faces, eyes, and textures 100% authentically.

Pipeline:
  1. Sharpness-aware reference selection + Burst Alignment (ORB+Homography -> ECC fallback)
  2. Ghost-resistant multi-frame temporal stacking (noise & grain elimination)
  3. Smart LAB CLAHE + gentle adaptive gamma low-light boost
  4. Conservative luminance unsharp masking (crisp textures, zero plastic smoothing)
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Dict, List, Tuple

import cv2
import numpy as np


@dataclass
class EngineResult:
    image_bgr: np.ndarray
    total_ms: float
    timings_ms: Dict[str, float] = field(default_factory=dict)
    frames_used: int = 1
    reference_index: int = 0
    align_methods: List[str] = field(default_factory=list)


def _select_reference_index(frames: List[np.ndarray]) -> int:
    """Pick the sharpest frame (highest Laplacian variance) as alignment anchor."""
    best_idx = 0
    best_score = -1.0
    for idx, frame in enumerate(frames):
        h, w = frame.shape[:2]
        scale = min(1.0, 480.0 / max(w, h))
        small = (
            cv2.resize(frame, (max(32, int(w * scale)), max(32, int(h * scale))), interpolation=cv2.INTER_AREA)
            if scale < 1.0
            else frame
        )
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        score = float(cv2.Laplacian(gray, cv2.CV_32F).var())
        if score > best_score:
            best_score = score
            best_idx = idx
    return best_idx


def _is_valid_homography(H: np.ndarray, width: int, height: int) -> bool:
    """Reject degenerate RANSAC homographies that warp or shear excessively."""
    if H is None or H.shape != (3, 3) or not np.all(np.isfinite(H)):
        return False
    det = float(np.linalg.det(H[:2, :2]))
    if det < 0.65 or det > 1.55:
        return False
    if abs(H[2, 0]) > 0.0015 or abs(H[2, 1]) > 0.0015:
        return False
    if abs(H[0, 2]) > width * 0.18 or abs(H[1, 2]) > height * 0.18:
        return False
    return True


def _align_frame(ref_gray: np.ndarray, cur_bgr: np.ndarray, ref_shape: Tuple[int, int]) -> Tuple[np.ndarray, str]:
    """
    Align cur_bgr onto ref_gray using ORB + RANSAC Homography,
    falling back to ECC affine alignment when sparse features occur.
    """
    h, w = ref_shape
    cur_h, cur_w = cur_bgr.shape[:2]
    if (cur_h, cur_w) != (h, w):
        cur_bgr = cv2.resize(cur_bgr, (w, h), interpolation=cv2.INTER_LINEAR)

    cur_gray = cv2.cvtColor(cur_bgr, cv2.COLOR_BGR2GRAY)

    # 1. Primary: ORB feature matching + RANSAC Homography (on <= 960px proxy for speed)
    scale = min(1.0, 960.0 / max(w, h))
    if scale < 1.0:
        pw, ph = max(64, int(w * scale)), max(64, int(h * scale))
        ref_p = cv2.resize(ref_gray, (pw, ph), interpolation=cv2.INTER_AREA)
        cur_p = cv2.resize(cur_gray, (pw, ph), interpolation=cv2.INTER_AREA)
    else:
        ref_p, cur_p = ref_gray, cur_gray

    orb = cv2.ORB_create(nfeatures=1200)
    kp1, des1 = orb.detectAndCompute(cur_p, None)
    kp2, des2 = orb.detectAndCompute(ref_p, None)

    if des1 is not None and des2 is not None and len(kp1) >= 12 and len(kp2) >= 12:
        matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
        raw_matches = matcher.knnMatch(des1, des2, k=2)
        good = [m for pair in raw_matches if len(pair) == 2 for m, n in [pair] if m.distance < 0.75 * n.distance]

        if len(good) >= 10:
            src_pts = np.float32([kp1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
            dst_pts = np.float32([kp2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
            if scale < 1.0:
                src_pts /= scale
                dst_pts /= scale
            M, inliers = cv2.estimateAffinePartial2D(
                src_pts, dst_pts, method=cv2.RANSAC, ransacReprojThreshold=3.5
            )
            if M is not None and np.all(np.isfinite(M)):
                tx, ty = float(M[0, 2]), float(M[1, 2])
                if abs(tx) <= w * 0.18 and abs(ty) <= h * 0.18:
                    aligned = cv2.warpAffine(
                        cur_bgr, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE
                    )
                    return aligned, "orb_affine"

            H, _ = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 4.0)
            if _is_valid_homography(H, w, h):
                aligned = cv2.warpPerspective(
                    cur_bgr, H, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE
                )
                return aligned, "orb_homography"

    # 2. Fallback: ECC (Enhanced Correlation Coefficient) on compact 320px proxy
    ecc_scale = min(1.0, 320.0 / max(w, h))
    ew, eh = max(48, int(w * ecc_scale)), max(48, int(h * ecc_scale))
    ref_e = cv2.resize(ref_gray, (ew, eh), interpolation=cv2.INTER_AREA)
    cur_e = cv2.resize(cur_gray, (ew, eh), interpolation=cv2.INTER_AREA)

    warp = np.eye(2, 3, dtype=np.float32)
    criteria = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 45, 1e-4)
    try:
        _, warp = cv2.findTransformECC(ref_e, cur_e, warp, cv2.MOTION_EUCLIDEAN, criteria)
        warp[0, 2] /= ecc_scale
        warp[1, 2] /= ecc_scale
        aligned = cv2.warpAffine(
            cur_bgr,
            warp,
            (w, h),
            flags=cv2.INTER_LINEAR + cv2.WARP_INVERSE_MAP,
            borderMode=cv2.BORDER_REPLICATE,
        )
        return aligned, "ecc"
    except cv2.error:
        return cur_bgr, "identity_fallback"


def _merge_aligned_burst(ref_bgr: np.ndarray, aligned_frames: List[np.ndarray]) -> np.ndarray:
    """
    Robust pixel-wise temporal merge: averages away sensor noise while rejecting
    any misaligned/moving foreground pixels that diverge from the sharp reference.
    """
    if len(aligned_frames) <= 1:
        return ref_bgr

    ref_f = ref_bgr.astype(np.float32)
    ref_luma = 0.114 * ref_f[:, :, 0] + 0.587 * ref_f[:, :, 1] + 0.299 * ref_f[:, :, 2]

    accum = ref_f.copy()
    weight_sum = np.ones(ref_luma.shape, dtype=np.float32)

    # Sigma = 24.0 (~9% of 255): tolerates sensor noise while rejecting ghosting (>50 diff)
    inv_2sigma2 = -0.5 / (24.0 * 24.0)

    for frame in aligned_frames:
        if frame is ref_bgr:
            continue
        cur_f = frame.astype(np.float32)
        cur_luma = 0.114 * cur_f[:, :, 0] + 0.587 * cur_f[:, :, 1] + 0.299 * cur_f[:, :, 2]
        diff = cur_luma - ref_luma
        w = np.exp((diff * diff) * inv_2sigma2)
        # Hard cutoff for severe motion mismatch to eliminate ghost trails
        w[np.abs(diff) > 48.0] = 0.0

        accum += cur_f * w[:, :, None]
        weight_sum += w

    merged = accum / np.maximum(weight_sum[:, :, None], 1e-4)
    merged_u8 = np.clip(merged, 0.0, 255.0).astype(np.uint8)

    # Edge-preserving bilateral pass on the stacked image cleans residual low-light
    # grain before tone-mapping without blurring eyes, eyebrows, hair, or text
    ycrcb = cv2.cvtColor(merged_u8, cv2.COLOR_BGR2YCrCb)
    y_ch, cr_ch, cb_ch = cv2.split(ycrcb)
    y_clean = cv2.bilateralFilter(y_ch, d=5, sigmaColor=16.0, sigmaSpace=5.0)
    cr_clean = cv2.bilateralFilter(cr_ch, d=7, sigmaColor=28.0, sigmaSpace=7.0)
    cb_clean = cv2.bilateralFilter(cb_ch, d=7, sigmaColor=28.0, sigmaSpace=7.0)
    return cv2.cvtColor(cv2.merge((y_clean, cr_clean, cb_clean)), cv2.COLOR_YCrCb2BGR)


def _smart_tone_map(bgr: np.ndarray) -> np.ndarray:
    """
    Apply LAB-space CLAHE + gentle adaptive gamma correction for clean shadow lift
    and natural color restoration, preserving highlights.
    """
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    l_chan, a_chan, b_chan = cv2.split(lab)

    mean_l = float(np.mean(l_chan))
    # Low-light boost factor: 0.0 (bright daylight) -> 1.0 (dim indoor)
    low_light = float(np.clip((125.0 - mean_l) / 85.0, 0.0, 1.0))

    # 1. Gentle adaptive gamma lift on normalized luminance in dim lighting
    if low_light > 0.05:
        gamma = float(np.clip(1.0 - 0.34 * low_light, 0.64, 1.0))
        lut = np.array([((i / 255.0) ** gamma) * 255.0 for i in range(256)], dtype=np.uint8)
        l_gamma = cv2.LUT(l_chan, lut)
    else:
        l_gamma = l_chan

    # 2. Conservative LAB CLAHE (gentle clipLimit prevents flat-tile grain stretch)
    clip_limit = 1.15 + 0.45 * low_light
    clahe = cv2.createCLAHE(clipLimit=clip_limit, tileGridSize=(8, 8))
    l_clahe = clahe.apply(l_gamma)

    blend_alpha = 0.25 + 0.12 * low_light
    l_out = cv2.addWeighted(l_gamma, 1.0 - blend_alpha, l_clahe, blend_alpha, 0)

    # Restore mild color saturation in lifted shadows (compensating gamma lift)
    if low_light > 0.1:
        sat_scale = 1.0 + 0.08 * low_light
        a_f = np.clip((a_chan.astype(np.float32) - 128.0) * sat_scale + 128.0, 0, 255).astype(np.uint8)
        b_f = np.clip((b_chan.astype(np.float32) - 128.0) * sat_scale + 128.0, 0, 255).astype(np.uint8)
    else:
        a_f, b_f = a_chan, b_chan

    merged_lab = cv2.merge((l_out, a_f, b_f))
    return cv2.cvtColor(merged_lab, cv2.COLOR_LAB2BGR)


def _conservative_sharpen(bgr: np.ndarray) -> np.ndarray:
    """
    Subtle luminance-only unsharp masking with noise coring and local bounds clamping
    so fine textures (eyes, hair, text) sharpen naturally without halos.
    """
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    l_chan, a_chan, b_chan = cv2.split(lab)

    l_f = l_chan.astype(np.float32)
    blurred = cv2.GaussianBlur(l_f, (0, 0), sigmaX=1.05)
    detail = l_f - blurred

    # Coring mask suppresses sharpening on flat-wall residual grain (< 3.5 levels)
    coring = np.clip((np.abs(detail) - 3.5) / 6.0, 0.0, 1.0)
    # Highlight guard prevents white halos on bright specular boundaries
    hi_guard = np.clip((242.0 - l_f) / 40.0, 0.0, 1.0)

    sharpened_l = l_f + detail * 0.45 * coring * hi_guard
    l_out = np.clip(sharpened_l, 0.0, 255.0).astype(np.uint8)

    return cv2.cvtColor(cv2.merge((l_out, a_chan, b_chan)), cv2.COLOR_LAB2BGR)


def process_burst(frames: List[np.ndarray]) -> EngineResult:
    """
    Run the full Version 1 Fidelity-First computational photography pipeline
    on 1..5 BGR OpenCV frames and return EngineResult.
    """
    if not frames:
        raise ValueError("process_burst requires at least 1 image frame.")

    t_start = time.perf_counter()
    timings: Dict[str, float] = {}

    # Cap at 5 frames for predictable memory & latency
    burst = frames[:5]
    ref_idx = _select_reference_index(burst)
    ref_bgr = burst[ref_idx]
    h, w = ref_bgr.shape[:2]
    ref_gray = cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2GRAY)

    # 1. Burst Alignment
    t0 = time.perf_counter()
    aligned_frames: List[np.ndarray] = []
    align_methods: List[str] = []
    for idx, frame in enumerate(burst):
        if idx == ref_idx:
            aligned_frames.append(ref_bgr)
            align_methods.append("reference")
        else:
            aligned, method = _align_frame(ref_gray, frame, (h, w))
            aligned_frames.append(aligned)
            align_methods.append(method)
    timings["align_ms"] = round((time.perf_counter() - t0) * 1000.0, 2)

    # 2. Temporal Merge / Stacking
    t1 = time.perf_counter()
    merged = _merge_aligned_burst(ref_bgr, aligned_frames)
    timings["merge_ms"] = round((time.perf_counter() - t1) * 1000.0, 2)

    # 3. Smart Tone Mapping & Low-Light Boost (LAB CLAHE + Adaptive Gamma)
    t2 = time.perf_counter()
    toned = _smart_tone_map(merged)
    timings["tonemap_ms"] = round((time.perf_counter() - t2) * 1000.0, 2)

    # 4. Conservative Unsharp Masking
    t3 = time.perf_counter()
    final_bgr = _conservative_sharpen(toned)
    timings["sharpen_ms"] = round((time.perf_counter() - t3) * 1000.0, 2)

    total_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
    return EngineResult(
        image_bgr=final_bgr,
        total_ms=total_ms,
        timings_ms=timings,
        frames_used=len(burst),
        reference_index=ref_idx,
        align_methods=align_methods,
    )
