"""Local development HTTP server implementing the same API contract without AWS."""

from __future__ import annotations

import hmac
import json
import os
import secrets
import shutil
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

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
JOB_TTL_SEC = int(os.environ.get("LOCAL_JOB_TTL_SEC", "3600"))
MAX_JOBS = int(os.environ.get("LOCAL_MAX_JOBS", "50"))
JOB_TIMEOUT_SEC = int(os.environ.get("LOCAL_JOB_TIMEOUT_SEC", "360"))
LOCAL_API_TOKEN = os.environ.get("LOCAL_API_TOKEN", "").strip() or secrets.token_urlsafe(24)

_jobs: dict[str, dict[str, Any]] = {}
_jobs_lock = threading.Lock()


def _is_allowed_origin(origin: str) -> bool:
    if not origin:
        return False
    try:
        parsed = urlparse(origin)
    except ValueError:
        return False
    if parsed.scheme not in {"http", "https"}:
        return False
    if parsed.username or parsed.password:
        return False
    return parsed.hostname in {"localhost", "127.0.0.1"}


def _is_authorized(header_token: str) -> bool:
    token = (header_token or "").strip()
    if not token:
        return False
    return hmac.compare_digest(token, LOCAL_API_TOKEN)


def _safe_local_host_header(host_header: str) -> str:
    candidate = (host_header or "").strip()
    if candidate:
        try:
            parsed = urlparse(f"http://{candidate}")
            _ = parsed.port
            if (
                parsed.hostname in {"localhost", "127.0.0.1"}
                and not parsed.username
                and not parsed.password
                and not parsed.path
            ):
                return candidate
        except ValueError:
            pass
    return f"127.0.0.1:{PORT}"


def _cleanup_jobs_locked(now: int | None = None) -> None:
    current = int(time.time()) if now is None else now

    # 1. Timeout stale active jobs
    for job_id, job in list(_jobs.items()):
        if job.get("status") in {"queued", "downloading"}:
            created_at = int(job.get("createdAt") or job.get("updatedAt") or current)
            if (current - created_at) > JOB_TIMEOUT_SEC:
                job["status"] = "error"
                job["errorCode"] = "JOB_TIMEOUT"
                job["error"] = "Processing timed out on the server."
                job["updatedAt"] = current
                shutil.rmtree(BASE_DIR / job_id, ignore_errors=True)

    # 2. Evict expired finished/errored jobs
    for job_id, job in list(_jobs.items()):
        if job.get("status") not in {"queued", "downloading"}:
            updated_at = int(job.get("updatedAt") or current)
            if (current - updated_at) > JOB_TTL_SEC:
                _jobs.pop(job_id, None)
                shutil.rmtree(BASE_DIR / job_id, ignore_errors=True)

    # 3. Enforce max job count by evicting oldest inactive jobs
    while len(_jobs) > MAX_JOBS:
        inactive = [
            (int(job.get("updatedAt") or 0), job_id)
            for job_id, job in _jobs.items()
            if job.get("status") not in {"queued", "downloading"}
        ]
        if not inactive:
            break
        inactive.sort()
        _, oldest_id = inactive[0]
        _jobs.pop(oldest_id, None)
        shutil.rmtree(BASE_DIR / oldest_id, ignore_errors=True)


def _set_job(job_id: str, data: dict[str, Any]) -> None:
    with _jobs_lock:
        now = int(time.time())
        existing = _jobs.get(job_id)
        payload = dict(data)
        payload["jobId"] = job_id
        payload["createdAt"] = int(
            payload.get("createdAt")
            or (existing.get("createdAt") if existing else None)
            or now
        )
        payload["updatedAt"] = now
        _jobs[job_id] = payload
        _cleanup_jobs_locked(now)


def _get_job(job_id: str) -> dict[str, Any] | None:
    with _jobs_lock:
        _cleanup_jobs_locked()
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
                "downloadToken": secrets.token_urlsafe(24),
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
            self.send_header("Access-Control-Allow-Headers", "content-type, x-local-token")

    def _send_json(self, code: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self._add_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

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

    def _require_auth(self) -> bool:
        if _is_authorized(self.headers.get("X-Local-Token", "")):
            return True
        self._send_error_json(
            401,
            "UNAUTHORIZED",
            "Missing or invalid X-Local-Token header.",
        )
        return False

    def do_OPTIONS(self) -> None:  # noqa: N802
        try:
            self.send_response(204)
            self._add_cors_headers()
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/jobs":
            self._send_error_json(404, "NOT_FOUND", "Route not found.")
            return

        if not self._require_auth():
            return

        raw_length = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_length)
        except ValueError:
            self._send_error_json(400, "INVALID_CONTENT_LENGTH", "Invalid Content-Length header.")
            return
        if length < 0:
            self._send_error_json(400, "INVALID_CONTENT_LENGTH", "Invalid Content-Length header.")
            return
        if length > 64 * 1024:
            self._send_error_json(413, "PAYLOAD_TOO_LARGE", "Payload too large.")
            return

        try:
            raw_bytes = self.rfile.read(length) if length > 0 else b""
            decoded = raw_bytes.decode("utf-8") if raw_bytes else "{}"
            body = json.loads(decoded)
            if not isinstance(body, dict):
                self._send_error_json(400, "INVALID_JSON", "Invalid JSON.")
                return
            url = validate_url(body.get("url"))
            fmt = validate_format(body.get("format", "mp4"))
            quality = validate_quality(body.get("quality", "best"))
            start_sec, end_sec = validate_trim_range(
                body.get("startTime"),
                body.get("endTime"),
                max_duration_sec=MAX_DURATION_SEC,
            )
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_error_json(400, "INVALID_JSON", "Invalid JSON.")
            return
        except ValidationError as exc:
            self._send_error_json(400, exc.code, str(exc), exc.params)
            return

        with _jobs_lock:
            _cleanup_jobs_locked()
            if len(_jobs) >= MAX_JOBS:
                self._send_error_json(
                    429,
                    "TOO_MANY_JOBS",
                    "Too many active jobs. Wait for current jobs to finish.",
                )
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
            if not self._require_auth():
                return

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
                safe_host = _safe_local_host_header(self.headers.get("Host", ""))
                dl_token = job.get("downloadToken", "")
                resp["downloadUrl"] = f"http://{safe_host}/files/{job_id}?token={dl_token}"
            self._send_json(200, resp)
            return

        if path.startswith("/files/"):
            raw_job_id = path[len("/files/") :]
            try:
                job_id = validate_job_id(raw_job_id)
            except ValidationError as exc:
                self._send_error_json(400, exc.code, str(exc))
                return

            job = _get_job(job_id)
            if not job or job.get("status") != "done":
                query_params = parse_qs(parsed.query)
                query_token = (query_params.get("token") or [""])[0]
                if not _is_authorized(self.headers.get("X-Local-Token", "")) and not query_token:
                    self._send_error_json(401, "UNAUTHORIZED", "Missing or invalid token.")
                    return
                self._send_error_json(404, "JOB_NOT_FOUND", "File not found.")
                return

            query_params = parse_qs(parsed.query)
            query_token = (query_params.get("token") or [""])[0].strip()
            expected_dl_token = str(job.get("downloadToken") or "")
            dl_token_ok = bool(query_token and expected_dl_token) and hmac.compare_digest(
                query_token, expected_dl_token
            )
            if not _is_authorized(self.headers.get("X-Local-Token", "")) and not dl_token_ok:
                self._send_error_json(401, "UNAUTHORIZED", "Missing or invalid token.")
                return

            filepath = Path(job["filepath"])
            if not filepath.is_file():
                self._send_error_json(404, "JOB_NOT_FOUND", "File expired.")
                return

            size = filepath.stat().st_size
            disposition = build_content_disposition(
                job["filename"], job.get("utf8Filename", job["filename"])
            )
            try:
                self.send_response(200)
                self._add_cors_headers()
                self.send_header("Content-Type", job.get("contentType", "application/octet-stream"))
                self.send_header("Content-Disposition", disposition)
                self.send_header("Content-Length", str(size))
                self.end_headers()
                with filepath.open("rb") as f:
                    shutil.copyfileobj(f, self.wfile)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return

        self._send_error_json(404, "NOT_FOUND", "Route not found.")


def main() -> None:
    BASE_DIR.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), LocalHandler)
    print(f"OnlineVideoDownloader local server listening on http://{HOST}:{PORT}")
    print(f"LOCAL_API_TOKEN={LOCAL_API_TOKEN}")
    print("Paste this token into Configure -> Local Token in the web UI.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
