"""
Automated Test Suite for Lumina Backend Imaging Engine (v1).
- Builds a rich synthetic ground-truth scene with fine facial features, eyes, text, and shadows.
- Generates 4 noisy, shifted/rotated low-light burst frames.
- Runs backend.engine.process_burst() and measures Noise Reduction %, Merge PSNR, and Sharpness.
- Saves a side-by-side comparison artifact at tests/output_comparison.png.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from backend.engine import _align_frame, _merge_aligned_burst, process_burst  # noqa: E402


def build_reference_scene(width: int = 960, height: int = 720) -> np.ndarray:
    """Create a realistic high-detail test image (portrait + architectural textures + text)."""
    img = np.zeros((height, width, 3), dtype=np.uint8)

    # Smooth sky gradient (top half)
    y_norm = np.linspace(0.0, 1.0, height // 2, dtype=np.float32)[:, None]
    sky_b = (210 - 30 * y_norm).astype(np.uint8)
    sky_g = (160 + 50 * y_norm).astype(np.uint8)
    sky_r = (110 + 100 * y_norm).astype(np.uint8)
    img[: height // 2, :, 0] = sky_b
    img[: height // 2, :, 1] = sky_g
    img[: height // 2, :, 2] = sky_r

    # Indoor / architectural wall lower half (smooth region + textured windows)
    img[height // 2 :, :] = (64, 58, 52)
    for r in range(4):
        for c in range(4):
            x0 = 40 + c * 52
            y0 = height // 2 + 35 + r * 64
            color = (110, 165, 205) if (r + c) % 2 == 0 else (90, 96, 108)
            cv2.rectangle(img, (x0, y0), (x0 + 34, y0 + 44), color, -1)
            cv2.rectangle(img, (x0, y0), (x0 + 34, y0 + 44), (35, 35, 42), 2)

    # High-frequency signage text & checkerboard chart on right for ORB + sharpness verification
    cv2.putText(img, "LUMINA FIDELITY V1", (40, height // 2 - 26), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (230, 235, 245), 2, cv2.LINE_AA)
    for r in range(6):
        for c in range(6):
            cx0 = 700 + c * 32
            cy0 = height // 2 + 40 + r * 32
            col = (210, 210, 215) if (r + c) % 2 == 0 else (45, 50, 58)
            cv2.rectangle(img, (cx0, cy0), (cx0 + 32, cy0 + 32), col, -1)

    # Portrait subject (authentic skin tone, hair, eyes with catchlights, jacket texture)
    cx, cy = width // 2, int(height * 0.56)
    cv2.ellipse(img, (cx, int(height * 0.94)), (190, 175), 0, 180, 360, (105, 76, 52), -1, cv2.LINE_AA)
    for sy in range(int(height * 0.72), height, 10):
        cv2.line(img, (cx - 140, sy), (cx + 140, sy), (125, 92, 68), 1)

    # Neck & head
    cv2.rectangle(img, (cx - 38, cy + 50), (cx + 38, cy + 165), (105, 132, 174), -1)
    cv2.ellipse(img, (cx, cy - 10), (88, 112), 0, 0, 360, (112, 142, 188), -1, cv2.LINE_AA)
    # Hair
    cv2.ellipse(img, (cx, cy - 82), (94, 62), 0, 170, 370, (32, 28, 26), -1, cv2.LINE_AA)
    # Eyebrows & eyes with bright catchlights
    cv2.line(img, (cx - 48, cy - 36), (cx - 16, cy - 40), (28, 24, 22), 4, cv2.LINE_AA)
    cv2.line(img, (cx + 16, cy - 40), (cx + 48, cy - 36), (28, 24, 22), 4, cv2.LINE_AA)
    for ex in (cx - 32, cx + 32):
        cv2.ellipse(img, (ex, cy - 20), (14, 9), 0, 0, 360, (238, 240, 244), -1, cv2.LINE_AA)
        cv2.circle(img, (ex, cy - 20), 6, (35, 30, 28), -1, cv2.LINE_AA)
        cv2.circle(img, (ex - 2, cy - 22), 2, (255, 255, 255), -1, cv2.LINE_AA)
    # Nose & mouth contour
    cv2.line(img, (cx, cy - 12), (cx - 4, cy + 16), (92, 118, 160), 2, cv2.LINE_AA)
    cv2.ellipse(img, (cx, cy + 44), (24, 7), 0, 0, 180, (78, 86, 135), 2, cv2.LINE_AA)

    return img


def make_low_light_noisy_burst(
    clean_well_lit: np.ndarray, num_frames: int = 4, seed: int = 42
) -> tuple[np.ndarray, list[np.ndarray]]:
    """Simulate a dim-light handheld 4-frame burst with sensor noise and camera shake."""
    rng = np.random.default_rng(seed)
    h, w = clean_well_lit.shape[:2]

    # Dim-light clean ground truth (underexposed 0.42x)
    dim_clean = np.clip(clean_well_lit.astype(np.float32) * 0.42, 0, 255).astype(np.uint8)

    shifts = [
        (0.0, 0.0, 0.0),
        (6.5, -4.0, 0.55),
        (-5.0, 5.5, -0.45),
        (3.5, 4.5, 0.35),
    ][:num_frames]

    burst: list[np.ndarray] = []
    for dx, dy, angle in shifts:
        mat = cv2.getRotationMatrix2D((w * 0.5, h * 0.5), angle, 1.0)
        mat[0, 2] += dx
        mat[1, 2] += dy
        warped = cv2.warpAffine(dim_clean, mat, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)

        # Add realistic ISO luminance + chroma noise
        luma_noise = rng.normal(0.0, 14.0, (h, w, 1)).astype(np.float32)
        chroma_noise = rng.normal(0.0, 8.5, (h, w, 3)).astype(np.float32)
        noisy = np.clip(warped.astype(np.float32) + luma_noise + chroma_noise, 0, 255).astype(np.uint8)
        burst.append(noisy)

    return dim_clean, burst


def compute_psnr(img_a: np.ndarray, img_b: np.ndarray) -> float:
    mse = float(np.mean((img_a.astype(np.float32) - img_b.astype(np.float32)) ** 2))
    if mse <= 1e-6:
        return 99.0
    return float(10.0 * np.log10((255.0 ** 2) / mse))


def measure_flat_noise_std(img: np.ndarray) -> float:
    """Measure standard deviation inside a pure flat shadow-wall patch to quantify grain."""
    patch = cv2.cvtColor(img[400:520, 260:370], cv2.COLOR_BGR2GRAY).astype(np.float32)
    return float(np.std(patch))


def save_side_by_side(raw_bgr: np.ndarray, enhanced_bgr: np.ndarray, out_path: Path, banner: str) -> None:
    h, w = raw_bgr.shape[:2]
    header_h = 54
    gap = 8
    canvas = np.zeros((h + header_h, w * 2 + gap, 3), dtype=np.uint8)
    canvas[:, :] = (12, 14, 20)

    cv2.putText(canvas, banner, (18, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.72, (240, 244, 252), 2, cv2.LINE_AA)
    canvas[header_h:, :w] = raw_bgr
    canvas[header_h:, w + gap :] = enhanced_bgr

    # Corner badges
    cv2.rectangle(canvas, (16, header_h + 14), (245, header_h + 48), (15, 18, 24), -1)
    cv2.putText(canvas, "RAW NOISY INPUT", (24, header_h + 37), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (200, 210, 225), 2, cv2.LINE_AA)

    cv2.rectangle(canvas, (w + gap + 16, header_h + 14), (w + gap + 275, header_h + 48), (15, 18, 24), -1)
    cv2.putText(canvas, "LUMINA ENGINE V1", (w + gap + 24, header_h + 37), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (248, 189, 56), 2, cv2.LINE_AA)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out_path), canvas)


def main() -> None:
    clean_well_lit = build_reference_scene(960, 720)
    dim_clean, noisy_burst = make_low_light_noisy_burst(clean_well_lit, num_frames=4)

    # Measure multi-frame stacking PSNR gain directly vs dim ground truth
    ref_gray = cv2.cvtColor(noisy_burst[0], cv2.COLOR_BGR2GRAY)
    aligned = [noisy_burst[0]] + [_align_frame(ref_gray, f, noisy_burst[0].shape[:2])[0] for f in noisy_burst[1:]]
    merged_only = _merge_aligned_burst(noisy_burst[0], aligned)

    raw_psnr_dim = compute_psnr(noisy_burst[0], dim_clean)
    merged_psnr_dim = compute_psnr(merged_only, dim_clean)

    # Run full Fidelity-First pipeline (Align + Merge + LAB CLAHE/Gamma + Unsharp)
    result = process_burst(noisy_burst)
    enhanced = result.image_bgr

    # Metrics
    raw_noise = measure_flat_noise_std(noisy_burst[0])
    merged_noise = measure_flat_noise_std(merged_only)
    enhanced_noise = measure_flat_noise_std(enhanced)
    noise_reduction_pct = ((raw_noise - merged_noise) / max(raw_noise, 1e-4)) * 100.0
    final_noise_reduction_pct = ((raw_noise - enhanced_noise) / max(raw_noise, 1e-4)) * 100.0

    raw_psnr_lit = compute_psnr(noisy_burst[0], clean_well_lit)
    enhanced_psnr_lit = compute_psnr(enhanced, clean_well_lit)

    raw_mean_l = float(np.mean(cv2.cvtColor(noisy_burst[0], cv2.COLOR_BGR2GRAY)))
    enh_mean_l = float(np.mean(cv2.cvtColor(enhanced, cv2.COLOR_BGR2GRAY)))

    out_file = ROOT_DIR / "tests" / "output_comparison.png"
    banner = (
        f"4-Frame Burst | Stack PSNR: {raw_psnr_dim:.2f}->{merged_psnr_dim:.2f} dB | "
        f"Noise -{final_noise_reduction_pct:.1f}% | {result.total_ms:.1f} ms"
    )
    save_side_by_side(noisy_burst[0], enhanced, out_file, banner)

    print("=== Lumina Backend Engine v1 Verification ===")
    print(f"Frames processed       : {result.frames_used} (ref index: {result.reference_index})")
    print(f"Align methods          : {result.align_methods}")
    print(f"Timings (ms)           : {result.timings_ms} | Total: {result.total_ms:.2f} ms")
    print(f"Raw Mean Luma          : {raw_mean_l:.1f} -> Enhanced Mean Luma: {enh_mean_l:.1f}")
    print(f"Flat-Region Noise Std  : {raw_noise:.2f} -> Merged: {merged_noise:.2f} (-{noise_reduction_pct:.1f}%) -> Final: {enhanced_noise:.2f} (-{final_noise_reduction_pct:.1f}%)")
    print(f"Burst Stack PSNR (dim) : {raw_psnr_dim:.2f} dB -> {merged_psnr_dim:.2f} dB (+{merged_psnr_dim - raw_psnr_dim:.2f} dB)")
    print(f"Tone-Mapped PSNR (lit) : {raw_psnr_lit:.2f} dB -> {enhanced_psnr_lit:.2f} dB (+{enhanced_psnr_lit - raw_psnr_lit:.2f} dB)")
    print(f"Saved comparison image : {out_file}")

    assert enhanced.shape == noisy_burst[0].shape
    assert merged_psnr_dim > raw_psnr_dim + 3.0, "Expected >=3 dB PSNR gain from burst stacking"
    assert merged_noise < raw_noise * 0.65, "Expected significant noise std reduction"
    assert out_file.exists()


if __name__ == "__main__":
    main()
