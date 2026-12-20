"""Local development HTTP server implementing the same API contract without AWS."""

from __future__ import annotations

import json
import os
import shutil
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from downloader import (
    ValidationError,
    build_content_disposition,
    classify_error,
    download_media,
    validate_format,
    validate_job_id,
    validate_quality,
    validate_trim_range,
    validate_url,
)

BASE_DIR = Path(os.environ.get("LOCAL_DOWNLOAD_DIR", "/tmp/ovd-local"))
HOST = os.environ.get("LOCAL_HOST", "0.0.0.0")
PORT = int(os.environ.get("LOCAL_PORT", "8080"))
COOKIES_PATH = Path(os.environ.get("LOCAL_COOKIES_PATH", "/cookies/cookies.txt"))
MAX_FILESIZE_MB = int(os.environ.get("MAX_FILESIZE_MB", "400"))
MAX_DURATION_SEC = int(os.environ.get("MAX_DURATION_SEC", "7200"))

_jobs: dict[str, dict[str, Any]] = {}
_jobs_lock = threading.Lock()


def _is_allowed_origin(origin: str) -> bool:
    if not origin:
        return False
    if origin == "null":
        return True
    parsed = urlparse(origin)
    return parsed.hostname in {"localhost", "127.0.0.1"}


def _set_job(job_id: str, data: dict[str, Any]) -> None:
    with _jobs_lock:
        payload = dict(data)
        payload["jobId"] = job_id
        payload["updatedAt"] = int(time.time())
        _jobs[job_id] = payload


def _get_job(job_id: str) -> dict[str, Any] | None:
    with _jobs_lock:
        job = _jobs.get(job_id)
        return dict(job) if job else None


def _run_job(
    job_id: str,
    url: str,
    fmt: str,
    quality: str,
    start_sec: float | None = None,
    end_sec: float | None = None,
) -> None:
    work_dir = BASE_DIR / job_id
    try:
        _set_job(job_id, {"status": "downloading", "format": fmt, "quality": quality})
        cookies = COOKIES_PATH if COOKIES_PATH.is_file() else None
        result = download_media(
            url=url,
            fmt=fmt,
            quality=quality,
            work_dir=work_dir,
            max_filesize_mb=MAX_FILESIZE_MB,
            max_duration_sec=MAX_DURATION_SEC,
            cookies_path=cookies,
            start_sec=start_sec,
            end_sec=end_sec,
        )
        _set_job(
            job_id,
            {
                "status": "done",
                "filepath": result["filepath"],
                "filename": result["filename"],
                "utf8Filename": result["utf8_filename"],
                "title": result["title"],
                "duration": result["duration"],
                "filesize": result["filesize"],
                "format": result["format"],
                "contentType": result["content_type"],
            },
        )
    except Exception as exc:
        error_code, error_msg = classify_error(exc)
        err_record: dict[str, Any] = {
            "status": "error",
            "format": fmt,
            "quality": quality,
            "errorCode": error_code,
            "error": error_msg,
        }
        if isinstance(exc, ValidationError) and exc.params:
            err_record["errorParams"] = exc.params
        _set_job(job_id, err_record)
        shutil.rmtree(work_dir, ignore_errors=True)


class LocalHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        print(f"[local] {self.address_string()} - {format % args}")

    def _add_cors_headers(self) -> None:
        origin = self.headers.get("Origin", "")
        if _is_allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "content-type")

    def _send_json(self, code: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._add_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_error_json(
        self,
        code: int,
        error_code: str,
        message: str,
        params: dict[str, Any] | None = None,
    ) -> None:
        payload: dict[str, Any] = {"errorCode": error_code, "error": message}
        if params:
            payload["errorParams"] = params
        self._send_json(code, payload)

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._add_cors_headers()
        self.end_headers()

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/jobs":
            self._send_error_json(404, "NOT_FOUND", "Route not found.")
            return

        length = int(self.headers.get("Content-Length", "0"))
        if length > 64 * 1024:
            self._send_error_json(413, "PAYLOAD_TOO_LARGE", "Payload too large.")
            return

        try:
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            url = validate_url(body.get("url"))
            fmt = validate_format(body.get("format", "mp4"))
            quality = validate_quality(body.get("quality", "best"))
            start_sec, end_sec = validate_trim_range(
                body.get("startTime"),
                body.get("endTime"),
                max_duration_sec=MAX_DURATION_SEC,
            )
        except json.JSONDecodeError:
            self._send_error_json(400, "INVALID_JSON", "Invalid JSON.")
            return
        except ValidationError as exc:
            self._send_error_json(400, exc.code, str(exc), exc.params)
            return

        job_id = str(uuid.uuid4())
        _set_job(job_id, {"status": "queued", "format": fmt, "quality": quality})
        thread = threading.Thread(
            target=_run_job,
            args=(job_id, url, fmt, quality, start_sec, end_sec),
            daemon=True,
        )
        thread.start()
        self._send_json(202, {"jobId": job_id, "status": "queued"})

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path

        if path.startswith("/jobs/"):
            raw_job_id = path[len("/jobs/") :]
            try:
                job_id = validate_job_id(raw_job_id)
            except ValidationError as exc:
                self._send_error_json(400, exc.code, str(exc))
                return

            job = _get_job(job_id)
            if not job:
                self._send_error_json(404, "JOB_NOT_FOUND", "Job not found.")
                return

            resp: dict[str, Any] = {
                "jobId": job_id,
                "status": job["status"],
            }
            for field in (
                "format",
                "quality",
                "title",
                "filename",
                "duration",
                "filesize",
                "error",
                "errorCode",
                "errorParams",
            ):
                if field in job and job[field] is not None:
                    resp[field] = job[field]

            if job["status"] == "done":
                host_header = self.headers.get("Host") or f"localhost:{PORT}"
                resp["downloadUrl"] = f"http://{host_header}/files/{job_id}"
            self._send_json(200, resp)
            return

        if path.startswith("/files/"):
            raw_job_id = path[len("/files/") :]
            try:
                job_id = validate_job_id(raw_job_id)
            except ValidationError:
                self._send_json(400, {"error": "ID de job inválido."})
                return

            job = _get_job(job_id)
            if not job or job.get("status") != "done":
                self._send_json(404, {"error": "Arquivo não encontrado."})
                return

            filepath = Path(job["filepath"])
            if not filepath.is_file():
                self._send_json(404, {"error": "Arquivo expirado."})
                return

            size = filepath.stat().st_size
            disposition = build_content_disposition(
                job["filename"], job.get("utf8Filename", job["filename"])
            )
            self.send_response(200)
            self._add_cors_headers()
            self.send_header("Content-Type", job.get("contentType", "application/octet-stream"))
            self.send_header("Content-Disposition", disposition)
            self.send_header("Content-Length", str(size))
            self.end_headers()
            with filepath.open("rb") as f:
                shutil.copyfileobj(f, self.wfile)
            return

        self._send_json(404, {"error": "Rota não encontrada."})


def main() -> None:
    BASE_DIR.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), LocalHandler)
    print(f"OnlineVideoDownloader local server listening on http://{HOST}:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
