"""Unit tests for local_server security, auth, CORS, error handling, and job eviction."""

from __future__ import annotations

import http.client
import json
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import local_server  # noqa: E402


class TestLocalServerSecurity(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.orig_base_dir = local_server.BASE_DIR
        self.orig_token = local_server.LOCAL_API_TOKEN
        self.orig_ttl = local_server.JOB_TTL_SEC
        self.orig_max_jobs = local_server.MAX_JOBS
        self.orig_timeout = local_server.JOB_TIMEOUT_SEC
        self.orig_port = local_server.PORT

        local_server.BASE_DIR = Path(self.tmpdir.name)
        local_server.LOCAL_API_TOKEN = "test-local-secret-token"
        with local_server._jobs_lock:
            local_server._jobs.clear()

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), local_server.LocalHandler)
        self.port = self.server.server_address[1]
        local_server.PORT = self.port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        with local_server._jobs_lock:
            local_server._jobs.clear()
        local_server.BASE_DIR = self.orig_base_dir
        local_server.LOCAL_API_TOKEN = self.orig_token
        local_server.JOB_TTL_SEC = self.orig_ttl
        local_server.MAX_JOBS = self.orig_max_jobs
        local_server.JOB_TIMEOUT_SEC = self.orig_timeout
        local_server.PORT = self.orig_port
        self.tmpdir.cleanup()

    def _request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            data = resp.read()
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, resp_headers, data
        finally:
            conn.close()

    def test_cors_rejects_null_and_allows_localhost(self) -> None:
        self.assertFalse(local_server._is_allowed_origin("null"))
        self.assertFalse(local_server._is_allowed_origin("https://evil.com"))
        self.assertFalse(local_server._is_allowed_origin("file://localhost/test"))
        self.assertTrue(local_server._is_allowed_origin("http://localhost:3000"))
        self.assertTrue(local_server._is_allowed_origin("http://127.0.0.1:8080"))

        status, hdrs, _ = self._request("OPTIONS", "/jobs", headers={"Origin": "null"})
        self.assertEqual(status, 204)
        self.assertNotIn("access-control-allow-origin", hdrs)

        status, hdrs, _ = self._request(
            "OPTIONS", "/jobs", headers={"Origin": "http://localhost:3000"}
        )
        self.assertEqual(status, 204)
        self.assertEqual(hdrs.get("access-control-allow-origin"), "http://localhost:3000")
        self.assertIn("x-local-token", hdrs.get("access-control-allow-headers", "").lower())

    def test_endpoints_require_local_token(self) -> None:
        status, _, data = self._request(
            "POST",
            "/jobs",
            body=json.dumps({"url": "https://youtu.be/dQw4w9WgXcQ"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(data)["errorCode"], "UNAUTHORIZED")

        job_id = "550e8400-e29b-41d4-a716-446655440000"
        status, _, data = self._request("GET", f"/jobs/{job_id}")
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(data)["errorCode"], "UNAUTHORIZED")

    def test_malformed_requests_do_not_crash_server(self) -> None:
        auth = {"X-Local-Token": local_server.LOCAL_API_TOKEN, "Content-Type": "application/json"}

        # Invalid Content-Length
        status, _, data = self._request(
            "POST", "/jobs", body=b"{}", headers={**auth, "Content-Length": "abc"}
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(data)["errorCode"], "INVALID_CONTENT_LENGTH")

        # Invalid UTF-8 bytes
        status, _, data = self._request(
            "POST", "/jobs", body=b"\xff\xfe", headers=auth
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(data)["errorCode"], "INVALID_JSON")

        # Non-object JSON
        status, _, data = self._request(
            "POST", "/jobs", body=b"[]", headers=auth
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(data)["errorCode"], "INVALID_JSON")

    def test_file_download_requires_token_and_uses_safe_host(self) -> None:
        job_id = "550e8400-e29b-41d4-a716-446655440000"
        job_dir = local_server.BASE_DIR / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        media_file = job_dir / "video.mp4"
        media_file.write_bytes(b"hello-mp4")

        local_server._set_job(
            job_id,
            {
                "status": "done",
                "downloadToken": "dl-secret-123",
                "filepath": str(media_file),
                "filename": "video.mp4",
                "utf8Filename": "video.mp4",
                "format": "mp4",
                "contentType": "video/mp4",
            },
        )

        # GET /jobs/{id} with spoofed Host falls back to 127.0.0.1:{PORT}
        status, _, data = self._request(
            "GET",
            f"/jobs/{job_id}",
            headers={"X-Local-Token": local_server.LOCAL_API_TOKEN, "Host": "evil.com"},
        )
        self.assertEqual(status, 200)
        dl_url = json.loads(data)["downloadUrl"]
        self.assertTrue(dl_url.startswith(f"http://127.0.0.1:{self.port}/files/{job_id}?token=dl-secret-123"))

        # Without token -> 401
        status, _, _ = self._request("GET", f"/files/{job_id}")
        self.assertEqual(status, 401)

        # With valid per-job token -> 200
        status, _, body = self._request("GET", f"/files/{job_id}?token=dl-secret-123")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"hello-mp4")

    def test_cleanup_evicts_expired_marks_timeout_and_caps_jobs(self) -> None:
        now = int(time.time())
        local_server.JOB_TTL_SEC = 60
        local_server.JOB_TIMEOUT_SEC = 30
        local_server.MAX_JOBS = 2

        stale_dir = local_server.BASE_DIR / "old-done"
        stale_dir.mkdir(parents=True, exist_ok=True)
        timeout_dir = local_server.BASE_DIR / "stuck-job"
        timeout_dir.mkdir(parents=True, exist_ok=True)

        with local_server._jobs_lock:
            local_server._jobs["old-done"] = {
                "jobId": "old-done",
                "status": "done",
                "createdAt": now - 120,
                "updatedAt": now - 120,
            }
            local_server._jobs["stuck-job"] = {
                "jobId": "stuck-job",
                "status": "downloading",
                "createdAt": now - 40,
                "updatedAt": now - 40,
            }
            local_server._jobs["done-1"] = {
                "jobId": "done-1",
                "status": "done",
                "createdAt": now - 20,
                "updatedAt": now - 20,
            }
            local_server._jobs["done-2"] = {
                "jobId": "done-2",
                "status": "done",
                "createdAt": now - 10,
                "updatedAt": now - 10,
            }
            local_server._cleanup_jobs_locked(now)

            self.assertNotIn("old-done", local_server._jobs)
            self.assertFalse(stale_dir.exists())
            self.assertEqual(local_server._jobs["stuck-job"]["status"], "error")
            self.assertEqual(local_server._jobs["stuck-job"]["errorCode"], "JOB_TIMEOUT")
            self.assertFalse(timeout_dir.exists())
            self.assertLessEqual(len(local_server._jobs), 2)

    def test_post_job_starts_with_auth_header(self) -> None:
        with mock.patch.object(local_server, "_run_job") as run_mock:
            status, _, data = self._request(
                "POST",
                "/jobs",
                body=json.dumps({"url": "https://youtu.be/dQw4w9WgXcQ", "format": "mp4"}).encode("utf-8"),
                headers={"X-Local-Token": local_server.LOCAL_API_TOKEN, "Content-Type": "application/json"},
            )
            self.assertEqual(status, 202)
            payload = json.loads(data)
            self.assertEqual(payload["status"], "queued")
            self.assertTrue(payload["jobId"])
            # Wait briefly for daemon thread invocation
            time.sleep(0.05)
            run_mock.assert_called_once()


if __name__ == "__main__":
    unittest.main()
