"""Unit tests for backend downloader validation and Lambda handler flows."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# Stub boto3/botocore if absent in the local test environment.
if "botocore" not in sys.modules:
    botocore_mod = types.ModuleType("botocore")
    botocore_cfg = types.ModuleType("botocore.config")
    botocore_exc = types.ModuleType("botocore.exceptions")

    class Config:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

    class ClientError(Exception):
        def __init__(self, error_response, operation_name):
            super().__init__(str(error_response))
            self.response = error_response
            self.operation_name = operation_name

    botocore_cfg.Config = Config
    botocore_exc.ClientError = ClientError
    botocore_mod.config = botocore_cfg
    botocore_mod.exceptions = botocore_exc
    sys.modules["botocore"] = botocore_mod
    sys.modules["botocore.config"] = botocore_cfg
    sys.modules["botocore.exceptions"] = botocore_exc
elif "botocore.config" not in sys.modules:
    botocore_cfg = types.ModuleType("botocore.config")

    class Config:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

    botocore_cfg.Config = Config
    sys.modules["botocore.config"] = botocore_cfg

if "boto3" not in sys.modules:
    boto3_mod = types.ModuleType("boto3")
    boto3_mod.client = lambda *args, **kwargs: None
    sys.modules["boto3"] = boto3_mod

import downloader  # noqa: E402
import handler  # noqa: E402
from botocore.exceptions import ClientError  # noqa: E402


class FakeBody:
    def __init__(self, data: bytes) -> None:
        self._data = data

    def read(self) -> bytes:
        return self._data


class FakeS3:
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.uploaded_files: list[tuple[str, str, str, dict]] = []

    def put_object(self, Bucket: str, Key: str, Body: bytes, **kwargs) -> None:
        self.objects[(Bucket, Key)] = Body

    def get_object(self, Bucket: str, Key: str) -> dict:
        if (Bucket, Key) not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": FakeBody(self.objects[(Bucket, Key)])}

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        if (Bucket, Key) not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        Path(Filename).write_bytes(self.objects[(Bucket, Key)])

    def upload_file(self, Filename: str, Bucket: str, Key: str, ExtraArgs=None) -> None:
        self.uploaded_files.append((Filename, Bucket, Key, ExtraArgs or {}))
        self.objects[(Bucket, Key)] = Path(Filename).read_bytes()

    def generate_presigned_url(self, ClientMethod: str, Params: dict, ExpiresIn: int) -> str:
        return f"https://example-presigned.local/{Params['Bucket']}/{Params['Key']}?ttl={ExpiresIn}"


class FakeLambdaClient:
    def __init__(self) -> None:
        self.invocations: list[dict] = []

    def invoke(self, **kwargs) -> dict:
        self.invocations.append(kwargs)
        return {"StatusCode": 202}


class FakeContext:
    function_name = "test-video-downloader"


class TestValidation(unittest.TestCase):
    def test_valid_urls_accepted(self) -> None:
        valid = [
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com/shorts/abc123",
            "https://m.youtube.com/watch?v=abc123",
            "https://music.youtube.com/watch?v=abc123",
            "https://youtu.be/dQw4w9WgXcQ",
            "https://www.instagram.com/reel/Cxyz123/",
            "https://instagram.com/p/Cxyz123/",
            "https://m.instagram.com/reels/Cxyz123/",
            "https://www.tiktok.com/@user/video/1234567890",
            "https://vm.tiktok.com/ZM123456/",
            "https://x.com/user/status/1234567890",
            "https://twitter.com/user/status/1234567890",
            "https://www.reddit.com/r/videos/comments/abc123/test/",
            "https://v.redd.it/abc123",
            "https://vimeo.com/123456789",
            "https://soundcloud.com/artist/track-name",
            "https://on.soundcloud.com/abcd1234",
        ]
        for url in valid:
            self.assertEqual(downloader.validate_url(url), url)

    def test_invalid_and_ssrf_urls_rejected(self) -> None:
        invalid = [
            "",
            "   ",
            "ftp://youtube.com/watch?v=abc",
            "file:///etc/passwd",
            "http://169.254.169.254/latest/meta-data/",
            "http://localhost:8080/jobs",
            "https://evil-youtube.com/watch?v=abc",
            "https://youtube.com.evil.com/watch?v=abc",
            "https://user:pass@www.youtube.com/watch?v=abc",
            "https://www.youtube.com/",
            "https://www.youtube.com/watch?v=abc def",
        ]
        for url in invalid:
            with self.assertRaises(downloader.ValidationError, msg=f"Should reject: {url}"):
                downloader.validate_url(url)

    def test_non_standard_port_rejected(self) -> None:
        with self.assertRaises(downloader.ValidationError) as ctx:
            downloader.validate_url("https://www.youtube.com:8443/watch?v=abc123")
        self.assertEqual(ctx.exception.code, "INVALID_PORT")

    def test_format_and_quality_validation(self) -> None:
        self.assertEqual(downloader.validate_format("MP4"), "mp4")
        self.assertEqual(downloader.validate_format("mp3"), "mp3")
        with self.assertRaises(downloader.ValidationError):
            downloader.validate_format("avi")

        self.assertEqual(downloader.validate_quality(None), "best")
        self.assertEqual(downloader.validate_quality("720"), "720")
        with self.assertRaises(downloader.ValidationError):
            downloader.validate_quality("4k")

    def test_job_id_validation_blocks_path_traversal(self) -> None:
        good = "550e8400-e29b-41d4-a716-446655440000"
        self.assertEqual(downloader.validate_job_id(good), good)
        for bad in ["../etc/passwd", "not-a-uuid", "550e8400-e29b-11d4-a716-446655440000"]:
            with self.assertRaises(downloader.ValidationError):
                downloader.validate_job_id(bad)

    def test_sanitize_filename_handles_accents_emojis_and_specials(self) -> None:
        ascii_name, utf8_name = downloader.sanitize_filename(
            'Música Incrível: "Ao Vivo" / 2026 🎵', "mp3"
        )
        self.assertTrue(ascii_name.endswith(".mp3"))
        self.assertNotIn("/", ascii_name)
        self.assertNotIn('"', ascii_name)
        self.assertIn("Musica Incrivel", ascii_name)
        self.assertTrue(utf8_name.endswith(".mp3"))
        header = downloader.build_content_disposition(ascii_name, utf8_name)
        self.assertIn("attachment; filename=", header)
        self.assertIn("filename*=UTF-8''", header)

    def test_classify_error_message_bot_block(self) -> None:
        msg = downloader.classify_error_message(
            RuntimeError("Sign in to confirm you're not a bot")
        )
        self.assertIn("config/cookies.txt", msg)

    def test_classify_error_message_format_unavailable(self) -> None:
        code, msg = downloader.classify_error(
            RuntimeError(
                "[youtube] iqG4sYh-Lcc: Requested format is not available. "
                "Use --list-formats for a list of available formats"
            )
        )
        self.assertEqual(code, "FORMAT_UNAVAILABLE")
        self.assertIn("formats", msg.lower())
        self.assertNotIn("removed", msg.lower())

    def test_mp4_format_selector_prioritizes_h264_aac(self) -> None:
        best_sel = downloader._build_mp4_format_selector("best")
        self.assertTrue(
            best_sel.startswith("bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a][acodec^=mp4a]/")
        )
        self.assertIn("/bestvideo[ext=mp4]+bestaudio[ext=m4a]/", best_sel)
        self.assertTrue(best_sel.endswith("/best"))

        q720_sel = downloader._build_mp4_format_selector("720")
        self.assertTrue(
            q720_sel.startswith(
                "bestvideo[ext=mp4][vcodec^=avc1][height<=720]+bestaudio[ext=m4a][acodec^=mp4a]/"
            )
        )
        self.assertIn("/bestvideo[ext=mp4][height<=720]+bestaudio[ext=m4a]/", q720_sel)
        self.assertTrue(q720_sel.endswith("/best"))

    def test_validate_trim_range(self) -> None:
        self.assertEqual(downloader.validate_trim_range(None, None), (None, None))
        self.assertEqual(downloader.validate_trim_range("", ""), (None, None))
        self.assertEqual(downloader.validate_trim_range("01:15", "01:45"), (75.0, 105.0))
        self.assertEqual(downloader.validate_trim_range("01:02:03", "01:03:03"), (3723.0, 3783.0))
        self.assertEqual(downloader.validate_trim_range(10, 40), (10.0, 40.0))
        self.assertEqual(downloader.validate_trim_range("00:30", ""), (30.0, None))
        self.assertEqual(downloader.validate_trim_range("", "00:30"), (None, 30.0))

        for bad_start, bad_end in [
            ("02:00", "01:00"),
            ("01:00", "01:00"),
            ("01:99", "02:00"),
            ("abc", "02:00"),
            ("00:00", "03:00:00"),
        ]:
            with self.assertRaises(downloader.ValidationError):
                downloader.validate_trim_range(bad_start, bad_end, max_duration_sec=7200)

    def test_find_downloaded_file_ignores_thumbnails(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            work = Path(td)
            (work / "output.webp").write_bytes(b"x" * 50000)
            (work / "output.jpg").write_bytes(b"y" * 50000)
            audio = work / "output.mp3"
            audio.write_bytes(b"a" * 1000)
            found = downloader._find_downloaded_file(work, "mp3")
            self.assertEqual(found, audio)


class TestHandler(unittest.TestCase):
    def setUp(self) -> None:
        self.s3 = FakeS3()
        self.lam = FakeLambdaClient()
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "BUCKET_NAME": "test-bucket",
                "MAX_FILESIZE_MB": "50",
                "PRESIGNED_TTL_SEC": "600",
            },
        )
        self.env_patch.start()
        handler._s3_client = self.s3
        handler._lambda_client = self.lam

    def tearDown(self) -> None:
        self.env_patch.stop()
        handler._s3_client = None
        handler._lambda_client = None

    def _http_event(self, method: str, path: str, body: dict | None = None) -> dict:
        event: dict = {
            "rawPath": path,
            "requestContext": {"http": {"method": method}},
        }
        if body is not None:
            event["body"] = json.dumps(body)
        return event

    def test_create_job_and_poll_flow(self) -> None:
        # 1. POST /jobs
        resp = handler.lambda_handler(
            self._http_event(
                "POST",
                "/jobs",
                {
                    "url": "https://youtu.be/dQw4w9WgXcQ",
                    "format": "mp4",
                    "quality": "720",
                },
            ),
            FakeContext(),
        )
        self.assertEqual(resp["statusCode"], 202)
        data = json.loads(resp["body"])
        job_id = data["jobId"]
        self.assertEqual(data["status"], "queued")
        self.assertEqual(len(self.lam.invocations), 1)
        self.assertEqual(self.lam.invocations[0]["InvocationType"], "Event")

        # 2. GET /jobs/{id} while queued
        poll1 = handler.lambda_handler(self._http_event("GET", f"/jobs/{job_id}"), FakeContext())
        self.assertEqual(poll1["statusCode"], 200)
        self.assertEqual(json.loads(poll1["body"])["status"], "queued")

        # 3. Worker finishes successfully
        worker_payload = json.loads(self.lam.invocations[0]["Payload"].decode("utf-8"))

        def fake_download_media(**kwargs):
            work_dir = Path(kwargs["work_dir"])
            out_file = work_dir / "output.mp4"
            out_file.write_bytes(b"fake-video-bytes")
            return {
                "filepath": str(out_file),
                "filename": "Sample Video.mp4",
                "utf8_filename": "Sample Vídeo.mp4",
                "title": "Sample Vídeo",
                "duration": 120,
                "filesize": 16,
                "format": "mp4",
                "content_type": "video/mp4",
            }

        with mock.patch.object(handler, "download_media", side_effect=fake_download_media):
            worker_res = handler.lambda_handler(worker_payload, FakeContext())

        self.assertTrue(worker_res["ok"])
        self.assertFalse((Path("/tmp") / job_id).exists())
        self.assertEqual(len(self.s3.uploaded_files), 1)

        # 4. GET /jobs/{id} returns presigned URL
        poll2 = handler.lambda_handler(self._http_event("GET", f"/jobs/{job_id}"), FakeContext())
        self.assertEqual(poll2["statusCode"], 200)
        done_body = json.loads(poll2["body"])
        self.assertEqual(done_body["status"], "done")
        self.assertIn("downloadUrl", done_body)
        self.assertIn("ttl=600", done_body["downloadUrl"])

    def test_worker_handles_bot_error_and_cleans_tmp(self) -> None:
        job_id = "550e8400-e29b-41d4-a716-446655440000"
        worker_payload = {
            "_worker": True,
            "job_id": job_id,
            "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "format": "mp3",
            "quality": "best",
        }
        with mock.patch.object(
            handler,
            "download_media",
            side_effect=RuntimeError("Sign in to confirm you're not a bot"),
        ):
            res = handler.lambda_handler(worker_payload, FakeContext())

        self.assertFalse(res["ok"])
        self.assertFalse((Path("/tmp") / job_id).exists())
        poll = handler.lambda_handler(self._http_event("GET", f"/jobs/{job_id}"), FakeContext())
        body = json.loads(poll["body"])
        self.assertEqual(body["status"], "error")
        self.assertEqual(body["errorCode"], "BOT_OR_LOGIN_REQUIRED")
        self.assertIn("cookies.txt", body["error"])

    def test_invalid_inputs_and_not_found(self) -> None:
        bad_url = handler.lambda_handler(
            self._http_event("POST", "/jobs", {"url": "http://127.0.0.1/secret"}),
            FakeContext(),
        )
        self.assertEqual(bad_url["statusCode"], 400)
        self.assertEqual(json.loads(bad_url["body"])["errorCode"], "UNSUPPORTED_PLATFORM")

        bad_id = handler.lambda_handler(
            self._http_event("GET", "/jobs/../../etc/passwd"), FakeContext()
        )
        self.assertEqual(bad_id["statusCode"], 400)
        self.assertEqual(json.loads(bad_id["body"])["errorCode"], "INVALID_JOB_ID")

        missing = handler.lambda_handler(
            self._http_event("GET", "/jobs/550e8400-e29b-41d4-a716-446655440000"),
            FakeContext(),
        )
        self.assertEqual(missing["statusCode"], 404)
        self.assertEqual(json.loads(missing["body"])["errorCode"], "JOB_NOT_FOUND")

        unknown = handler.lambda_handler(
            self._http_event("DELETE", "/jobs"), FakeContext()
        )
        self.assertEqual(unknown["statusCode"], 404)
        self.assertEqual(json.loads(unknown["body"])["errorCode"], "NOT_FOUND")

    def test_oversized_request_body_rejected(self) -> None:
        big_event = {
            "rawPath": "/jobs",
            "requestContext": {"http": {"method": "POST"}},
            "body": json.dumps({"url": "https://youtu.be/abc", "pad": "x" * 20000}),
        }
        resp = handler.lambda_handler(big_event, FakeContext())
        self.assertEqual(resp["statusCode"], 400)
        self.assertEqual(json.loads(resp["body"])["errorCode"], "PAYLOAD_TOO_LARGE")

    def test_get_s3_client_uses_regional_endpoint(self) -> None:
        handler._s3_client = None
        captured: dict = {}

        def fake_client(service: str, **kwargs):
            captured["service"] = service
            captured["kwargs"] = kwargs
            return object()

        with mock.patch.dict(os.environ, {"AWS_REGION": "sa-east-1"}, clear=False):
            with mock.patch.object(handler.boto3, "client", side_effect=fake_client):
                handler.get_s3_client()

        self.assertEqual(captured["service"], "s3")
        self.assertEqual(captured["kwargs"]["region_name"], "sa-east-1")
        self.assertEqual(captured["kwargs"]["endpoint_url"], "https://s3.sa-east-1.amazonaws.com")
        self.assertIn("config", captured["kwargs"])

    def test_create_job_forwards_trim_range(self) -> None:
        resp = handler.lambda_handler(
            self._http_event(
                "POST",
                "/jobs",
                {
                    "url": "https://youtu.be/dQw4w9WgXcQ",
                    "format": "mp4",
                    "quality": "720",
                    "startTime": "01:10",
                    "endTime": "01:40",
                },
            ),
            FakeContext(),
        )
        self.assertEqual(resp["statusCode"], 202)
        worker_payload = json.loads(self.lam.invocations[0]["Payload"].decode("utf-8"))
        self.assertEqual(worker_payload["start_sec"], 70.0)
        self.assertEqual(worker_payload["end_sec"], 100.0)

        captured_args: dict = {}

        def fake_dl(**kwargs):
            captured_args.update(kwargs)
            work_dir = Path(kwargs["work_dir"])
            out = work_dir / "output.mp4"
            out.write_bytes(b"clip")
            return {
                "filepath": str(out),
                "filename": "clip.mp4",
                "utf8_filename": "clip.mp4",
                "title": "clip",
                "duration": 30,
                "filesize": 4,
                "format": "mp4",
                "content_type": "video/mp4",
            }

        with mock.patch.object(handler, "download_media", side_effect=fake_dl):
            res = handler.lambda_handler(worker_payload, FakeContext())
        self.assertTrue(res["ok"])
        self.assertEqual(captured_args["start_sec"], 70.0)
        self.assertEqual(captured_args["end_sec"], 100.0)

    def test_healthcheck_event(self) -> None:
        fake_yt_dlp = types.ModuleType("yt_dlp")
        fake_yt_dlp.version = types.SimpleNamespace(__version__="2026.12.12")
        with mock.patch.dict(sys.modules, {"yt_dlp": fake_yt_dlp}):
            with mock.patch.object(
                handler.shutil,
                "which",
                side_effect=lambda name: f"/usr/local/bin/{name}" if name in {"ffmpeg", "deno"} else None,
            ):
                res = handler.lambda_handler({"_healthcheck": True}, FakeContext())
        self.assertTrue(res["ok"])
        self.assertEqual(res["ytDlpVersion"], "2026.12.12")
        self.assertTrue(res["ffmpeg"])
        self.assertTrue(res["deno"])

    def test_get_job_marks_stale_job_as_timeout(self) -> None:
        job_id = "550e8400-e29b-41d4-a716-446655440000"
        stale_ts = 1000
        self.s3.put_object(
            Bucket="test-bucket",
            Key=f"jobs/{job_id}.json",
            Body=json.dumps(
                {
                    "jobId": job_id,
                    "status": "downloading",
                    "format": "mp4",
                    "quality": "720",
                    "createdAt": stale_ts,
                    "updatedAt": stale_ts,
                }
            ).encode("utf-8"),
        )
        with mock.patch.dict(os.environ, {"JOB_TIMEOUT_SEC": "360"}, clear=False):
            with mock.patch.object(handler.time, "time", return_value=stale_ts + 400):
                resp = handler.lambda_handler(self._http_event("GET", f"/jobs/{job_id}"), FakeContext())
        self.assertEqual(resp["statusCode"], 200)
        body = json.loads(resp["body"])
        self.assertEqual(body["status"], "error")
        self.assertEqual(body["errorCode"], "JOB_TIMEOUT")
        persisted = json.loads(self.s3.objects[("test-bucket", f"jobs/{job_id}.json")].decode("utf-8"))
        self.assertEqual(persisted["errorCode"], "JOB_TIMEOUT")


class TestSSRFGuards(unittest.TestCase):
    def test_is_public_ip_blocks_private_and_reserved(self) -> None:
        blocked = [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fc00::1",
            "fe80::1",
            "::ffff:169.254.169.254",
            "not-an-ip",
        ]
        for ip in blocked:
            self.assertFalse(downloader.is_public_ip(ip), f"Should block IP: {ip}")

        allowed = ["8.8.8.8", "142.250.79.46", "2607:f8b0:4005:805::200e"]
        for ip in allowed:
            self.assertTrue(downloader.is_public_ip(ip), f"Should allow IP: {ip}")

    def test_validate_public_host_rejects_private_resolution(self) -> None:
        def private_resolver(host, port, type=0):
            return [(2, 1, 6, "", ("169.254.169.254", 0))]

        with self.assertRaises(downloader.ValidationError) as ctx:
            downloader.validate_public_host("www.youtube.com", resolver=private_resolver)
        self.assertEqual(ctx.exception.code, "PRIVATE_IP_FORBIDDEN")

        def public_resolver(host, port, type=0):
            return [(2, 1, 6, "", ("142.250.79.46", 0))]

        self.assertEqual(
            downloader.validate_public_host("www.youtube.com", resolver=public_resolver),
            ["142.250.79.46"],
        )

    def test_validate_redirect_chain_blocks_evil_and_private_targets(self) -> None:
        import urllib.error

        def public_resolver(host, port, type=0):
            return [(2, 1, 6, "", ("142.250.79.46", 0))]

        class FakeResp:
            status = 200
            headers = {}

            def close(self):
                pass

        class FakeOpener:
            def __init__(self, responses):
                self._responses = list(responses)

            def open(self, req, timeout=10):
                item = self._responses.pop(0)
                if isinstance(item, Exception):
                    raise item
                return item

        # Redirect to metadata endpoint -> blocked
        meta_err = urllib.error.HTTPError(
            "https://youtu.be/abc",
            302,
            "Found",
            {"Location": "http://169.254.169.254/latest/meta-data/"},
            None,
        )
        with self.assertRaises(downloader.ValidationError) as ctx:
            downloader.validate_redirect_chain(
                "https://youtu.be/abc",
                resolver=public_resolver,
                opener=FakeOpener([meta_err]),
            )
        self.assertEqual(ctx.exception.code, "REDIRECT_FORBIDDEN")

        # Redirect to external disallowed domain -> blocked
        evil_err = urllib.error.HTTPError(
            "https://youtu.be/abc",
            301,
            "Moved",
            {"Location": "https://evil.com/payload"},
            None,
        )
        with self.assertRaises(downloader.ValidationError) as ctx:
            downloader.validate_redirect_chain(
                "https://youtu.be/abc",
                resolver=public_resolver,
                opener=FakeOpener([evil_err]),
            )
        self.assertEqual(ctx.exception.code, "REDIRECT_FORBIDDEN")

        # Too many redirects -> blocked
        loops = [
            urllib.error.HTTPError(
                "https://youtu.be/abc",
                302,
                "Found",
                {"Location": "https://www.youtube.com/watch?v=abc"},
                None,
            )
            for _ in range(7)
        ]
        with self.assertRaises(downloader.ValidationError) as ctx:
            downloader.validate_redirect_chain(
                "https://youtu.be/abc",
                resolver=public_resolver,
                opener=FakeOpener(loops),
                max_redirects=5,
            )
        self.assertEqual(ctx.exception.code, "REDIRECT_FORBIDDEN")

        # Valid allowlisted redirect chain -> succeeds
        ok_redirect = urllib.error.HTTPError(
            "https://youtu.be/abc",
            302,
            "Found",
            {"Location": "https://www.youtube.com/watch?v=abc"},
            None,
        )
        final_url = downloader.validate_redirect_chain(
            "https://youtu.be/abc",
            resolver=public_resolver,
            opener=FakeOpener([ok_redirect, FakeResp()]),
        )
        self.assertEqual(final_url, "https://www.youtube.com/watch?v=abc")

    def test_public_ip_only_guard_blocks_private_dns_and_restores(self) -> None:
        fake_private = [(2, 1, 6, "", ("169.254.169.254", 80))]
        saved_orig = downloader._orig_getaddrinfo
        saved_socket_fn = downloader.socket.getaddrinfo
        try:
            downloader._orig_getaddrinfo = lambda *a, **k: fake_private
            downloader.socket.getaddrinfo = downloader._guarded_getaddrinfo
            with downloader.public_ip_only_guard():
                with self.assertRaises(downloader.ValidationError) as ctx:
                    downloader.socket.getaddrinfo("example.com", 80)
                self.assertEqual(ctx.exception.code, "PRIVATE_IP_FORBIDDEN")
            # Outside guard, thread-local flag is False so normal resolution works.
            self.assertEqual(downloader.socket.getaddrinfo("example.com", 80), fake_private)
        finally:
            downloader._orig_getaddrinfo = saved_orig
            downloader.socket.getaddrinfo = saved_socket_fn


if __name__ == "__main__":
    unittest.main()
