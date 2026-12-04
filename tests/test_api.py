"""Integration verification for FastAPI endpoints (/health, /docs, /process-burst)."""

from __future__ import annotations

import sys
import time
import urllib.request
import uuid
from pathlib import Path

import cv2
import numpy as np

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from tests.test_engine import build_reference_scene, make_low_light_noisy_burst  # noqa: E402


def main() -> None:
    time.sleep(0.5)
    with urllib.request.urlopen("http://127.0.0.1:8000/health") as r:
        health_body = r.read().decode()
        print("GET /health:", r.status, health_body)
        assert r.status == 200
        assert '"ready"' in health_body

    with urllib.request.urlopen("http://127.0.0.1:8000/docs") as r:
        docs_html = r.read().decode()
        print("GET /docs:", r.status, "Swagger UI:", "swagger-ui" in docs_html.lower())
        assert r.status == 200
        assert "swagger-ui" in docs_html.lower()

    _, burst = make_low_light_noisy_burst(build_reference_scene(640, 480), num_frames=4)
    boundary = "----LuminaBoundary" + uuid.uuid4().hex
    body = bytearray()
    for i, frame in enumerate(burst):
        ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
        assert ok
        body.extend(f"--{boundary}\r\n".encode())
        body.extend(f'Content-Disposition: form-data; name="files"; filename="frame_{i}.jpg"\r\n'.encode())
        body.extend(b"Content-Type: image/jpeg\r\n\r\n")
        body.extend(buf.tobytes())
        body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode())

    req = urllib.request.Request(
        "http://127.0.0.1:8000/process-burst",
        data=bytes(body),
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Origin": "https://luminacam-six.vercel.app",
        },
        method="POST",
    )
    with urllib.request.urlopen(req) as r:
        resp_bytes = r.read()
        decoded = cv2.imdecode(np.frombuffer(resp_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
        print("POST /process-burst:", r.status, r.headers.get("Content-Type"), "Bytes:", len(resp_bytes), "Shape:", decoded.shape)
        print("CORS Allow-Origin:", r.headers.get("Access-Control-Allow-Origin"))
        print(
            "Timing Headers -> Total:",
            r.headers.get("X-Processing-Time-Ms"),
            "ms | Frames:",
            r.headers.get("X-Frames-Used"),
            "| Align:",
            r.headers.get("X-Align-Methods"),
        )
        assert r.status == 200
        assert decoded is not None and decoded.shape == (480, 640, 3)


if __name__ == "__main__":
    main()
