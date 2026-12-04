"""
FastAPI Backend for Lumina Imaging Engine (Version 1).
Exposes:
  - GET  /health         -> {"status": "ready"}
  - POST /process-burst  -> Accepts List[UploadFile], runs engine.process_burst, returns enhanced JPEG + timing headers.
"""

from __future__ import annotations

from typing import List

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

from backend.engine import process_burst

app = FastAPI(
    title="Lumina Imaging Engine API",
    version="1.0.0",
    description="Fidelity-First OpenCV + NumPy Computational Photography Backend",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=[
        "X-Processing-Time-Ms",
        "X-Align-Ms",
        "X-Merge-Ms",
        "X-Tonemap-Ms",
        "X-Sharpen-Ms",
        "X-Frames-Used",
        "X-Align-Methods",
    ],
)


@app.get("/")
async def root():
    return {
        "service": "Lumina Imaging Engine API",
        "version": "1.0.0",
        "status": "ready",
        "endpoints": {
            "health": "/health",
            "docs": "/docs",
            "process_burst": "POST /process-burst",
        },
    }


@app.get("/health")
async def health_check():
    return {"status": "ready"}


@app.post("/process-burst")
async def process_burst_endpoint(files: List[UploadFile] = File(...)):
    if not files:
        raise HTTPException(status_code=400, detail="At least one image file is required.")

    frames: List[np.ndarray] = []
    for upload in files[:5]:
        raw_bytes = await upload.read()
        if not raw_bytes:
            continue
        arr = np.frombuffer(raw_bytes, dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img is None:
            raise HTTPException(
                status_code=400,
                detail=f"Unable to decode uploaded image '{upload.filename}'.",
            )
        frames.append(img)

    if not frames:
        raise HTTPException(status_code=400, detail="No valid image frames decoded.")

    result = process_burst(frames)
    ok, encoded = cv2.imencode(".jpg", result.image_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 95])
    if not ok:
        raise HTTPException(status_code=500, detail="Failed to encode output JPEG.")

    headers = {
        "X-Processing-Time-Ms": str(result.total_ms),
        "X-Align-Ms": str(result.timings_ms.get("align_ms", 0.0)),
        "X-Merge-Ms": str(result.timings_ms.get("merge_ms", 0.0)),
        "X-Tonemap-Ms": str(result.timings_ms.get("tonemap_ms", 0.0)),
        "X-Sharpen-Ms": str(result.timings_ms.get("sharpen_ms", 0.0)),
        "X-Frames-Used": str(result.frames_used),
        "X-Align-Methods": ",".join(result.align_methods),
        "Cache-Control": "no-store",
    }

    return Response(content=encoded.tobytes(), media_type="image/jpeg", headers=headers)
