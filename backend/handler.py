"""AWS Lambda handler supporting async API Gateway HTTP API v2 jobs."""

from __future__ import annotations

import base64
import json
import logging
import os
import shutil
import time
import uuid
from pathlib import Path
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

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

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

_s3_client: Any = None
_lambda_client: Any = None


def get_s3_client() -> Any:
    global _s3_client
    if _s3_client is None:
        region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
        kwargs: dict[str, Any] = {
            "config": Config(
                signature_version="s3v4",
                s3={"addressing_style": "virtual"},
            )
        }
        if region:
            # Force regional endpoint so presigned URLs outside us-east-1 don't hit
            # a 307 redirect from s3.amazonaws.com (which strips CORS headers).
            kwargs["region_name"] = region
            kwargs["endpoint_url"] = f"https://s3.{region}.amazonaws.com"
        _s3_client = boto3.client("s3", **kwargs)
    return _s3_client


def get_lambda_client() -> Any:
    global _lambda_client
    if _lambda_client is None:
        _lambda_client = boto3.client("lambda")
    return _lambda_client


def _config() -> dict[str, Any]:
    return {
        "bucket": os.environ["BUCKET_NAME"],
        "max_filesize_mb": int(os.environ.get("MAX_FILESIZE_MB", "400")),
        "max_duration_sec": int(os.environ.get("MAX_DURATION_SEC", "7200")),
        "cookies_key": os.environ.get("COOKIES_S3_KEY", "config/cookies.txt"),
        "presigned_ttl_sec": int(os.environ.get("PRESIGNED_TTL_SEC", "600")),
        "job_timeout_sec": int(os.environ.get("JOB_TIMEOUT_SEC", "360")),
    }


def _json_response(status_code: int, body: dict[str, Any]) -> dict[str, Any]:
    return {
        "statusCode": status_code,
        "headers": {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
        },
        "body": json.dumps(body, ensure_ascii=False),
    }


def _job_key(job_id: str) -> str:
    return f"jobs/{job_id}.json"


def _write_job(bucket: str, job_id: str, data: dict[str, Any]) -> None:
    payload = dict(data)
    payload["jobId"] = job_id
    payload["updatedAt"] = int(time.time())
    get_s3_client().put_object(
        Bucket=bucket,
        Key=_job_key(job_id),
        Body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        ContentType="application/json; charset=utf-8",
    )


def _read_job(bucket: str, job_id: str) -> dict[str, Any] | None:
    try:
        resp = get_s3_client().get_object(Bucket=bucket, Key=_job_key(job_id))
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in {"NoSuchKey", "404", "NotFound"}:
            return None
        raise
    raw = resp["Body"].read().decode("utf-8")
    return json.loads(raw)


def _fetch_cookies_if_present(bucket: str, cookies_key: str, dest: Path) -> Path | None:
    try:
        get_s3_client().download_file(bucket, cookies_key, str(dest))
        return dest
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in {"NoSuchKey", "404", "NotFound", "403"}:
            return None
        logger.warning("Could not fetch optional cookies file: %s", code)
        return None


MAX_REQUEST_BODY_BYTES = 16 * 1024


def _parse_body(event: dict[str, Any]) -> dict[str, Any]:
    raw_body = event.get("body")
    if not raw_body:
        return {}
    if isinstance(raw_body, str) and len(raw_body.encode("utf-8")) > MAX_REQUEST_BODY_BYTES:
        raise ValidationError("Request payload is too large.", code="PAYLOAD_TOO_LARGE")
    if event.get("isBase64Encoded"):
        raw_body = base64.b64decode(raw_body).decode("utf-8")
        if len(raw_body.encode("utf-8")) > MAX_REQUEST_BODY_BYTES:
            raise ValidationError("Request payload is too large.", code="PAYLOAD_TOO_LARGE")
    parsed = json.loads(raw_body)
    if not isinstance(parsed, dict):
        raise ValidationError("Invalid request body.", code="INVALID_JSON")
    return parsed


def _error_response(
    status_code: int,
    code: str,
    message: str,
    params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {"errorCode": code, "error": message}
    if params:
        body["errorParams"] = params
    return _json_response(status_code, body)


def _handle_healthcheck() -> dict[str, Any]:
    """Internal Lambda smoke check invoked by CI/CD after image updates."""
    import yt_dlp

    ffmpeg = bool(shutil.which("ffmpeg"))
    deno = bool(shutil.which("deno"))
    version = getattr(getattr(yt_dlp, "version", None), "__version__", "unknown")
    return {
        "ok": ffmpeg and deno,
        "ytDlpVersion": version,
        "ffmpeg": ffmpeg,
        "deno": deno,
    }


def _handle_worker(event: dict[str, Any]) -> dict[str, Any]:
    cfg = _config()
    bucket = cfg["bucket"]
    job_id = validate_job_id(event.get("job_id"))
    url = validate_url(event.get("url"))
    fmt = validate_format(event.get("format", "mp4"))
    quality = validate_quality(event.get("quality", "best"))
    created_at = int(event.get("created_at") or time.time())
    start_sec, end_sec = validate_trim_range(
        event.get("start_sec"),
        event.get("end_sec"),
        max_duration_sec=cfg["max_duration_sec"],
    )

    work_dir = Path("/tmp") / job_id
    try:
        _write_job(
            bucket,
            job_id,
            {
                "status": "downloading",
                "format": fmt,
                "quality": quality,
                "createdAt": created_at,
            },
        )
        work_dir.mkdir(parents=True, exist_ok=True)
        cookies_path = _fetch_cookies_if_present(
            bucket, cfg["cookies_key"], work_dir / "cookies.txt"
        )

        result = download_media(
            url=url,
            fmt=fmt,
            quality=quality,
            work_dir=work_dir,
            max_filesize_mb=cfg["max_filesize_mb"],
            max_duration_sec=cfg["max_duration_sec"],
            cookies_path=cookies_path,
            start_sec=start_sec,
            end_sec=end_sec,
        )

        s3_key = f"downloads/{job_id}/{result['filename']}"
        disposition = build_content_disposition(
            result["filename"], result["utf8_filename"]
        )
        get_s3_client().upload_file(
            result["filepath"],
            bucket,
            s3_key,
            ExtraArgs={
                "ContentType": result["content_type"],
                "ContentDisposition": disposition,
            },
        )

        _write_job(
            bucket,
            job_id,
            {
                "status": "done",
                "createdAt": created_at,
                "s3Key": s3_key,
                "filename": result["filename"],
                "utf8Filename": result["utf8_filename"],
                "title": result["title"],
                "duration": result["duration"],
                "filesize": result["filesize"],
                "format": result["format"],
                "contentType": result["content_type"],
            },
        )
        logger.info("Job %s completed (%s bytes)", job_id, result["filesize"])
        return {"ok": True, "jobId": job_id}
    except Exception as exc:
        logger.exception("Job %s failed", job_id)
        error_code, error_msg = classify_error(exc)
        err_record: dict[str, Any] = {
            "status": "error",
            "format": fmt,
            "quality": quality,
            "createdAt": created_at,
            "errorCode": error_code,
            "error": error_msg,
        }
        if isinstance(exc, ValidationError) and exc.params:
            err_record["errorParams"] = exc.params
        _write_job(bucket, job_id, err_record)
        return {"ok": False, "jobId": job_id}
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def _handle_create_job(event: dict[str, Any], context: Any) -> dict[str, Any]:
    cfg = _config()
    try:
        body = _parse_body(event)
        url = validate_url(body.get("url"))
        fmt = validate_format(body.get("format", "mp4"))
        quality = validate_quality(body.get("quality", "best"))
        start_sec, end_sec = validate_trim_range(
            body.get("startTime"),
            body.get("endTime"),
            max_duration_sec=cfg["max_duration_sec"],
        )
    except json.JSONDecodeError:
        return _error_response(400, "INVALID_JSON", "Invalid JSON.")
    except ValidationError as exc:
        return _error_response(400, exc.code, str(exc), exc.params)

    job_id = str(uuid.uuid4())
    now = int(time.time())
    _write_job(
        cfg["bucket"],
        job_id,
        {
            "status": "queued",
            "format": fmt,
            "quality": quality,
            "createdAt": now,
        },
    )

    function_name = getattr(context, "function_name", None) or os.environ.get(
        "AWS_LAMBDA_FUNCTION_NAME"
    )
    if not function_name:
        return _error_response(500, "INTERNAL_CONFIG", "Function configuration is incomplete.")

    worker_payload = {
        "_worker": True,
        "job_id": job_id,
        "url": url,
        "format": fmt,
        "quality": quality,
        "start_sec": start_sec,
        "end_sec": end_sec,
        "created_at": now,
    }
    get_lambda_client().invoke(
        FunctionName=function_name,
        InvocationType="Event",
        Payload=json.dumps(worker_payload).encode("utf-8"),
    )

    return _json_response(202, {"jobId": job_id, "status": "queued"})


def _handle_get_job(raw_job_id: str) -> dict[str, Any]:
    cfg = _config()
    try:
        job_id = validate_job_id(raw_job_id)
    except ValidationError as exc:
        return _error_response(400, exc.code, str(exc))

    job = _read_job(cfg["bucket"], job_id)
    if job is None:
        return _error_response(404, "JOB_NOT_FOUND", "Job not found.")

    if job.get("status") in {"queued", "downloading"}:
        created_at = job.get("createdAt") or job.get("updatedAt")
        if created_at is not None and (int(time.time()) - int(created_at)) > cfg["job_timeout_sec"]:
            timed_out: dict[str, Any] = {
                "status": "error",
                "format": job.get("format"),
                "quality": job.get("quality"),
                "createdAt": int(created_at),
                "errorCode": "JOB_TIMEOUT",
                "error": "Processing timed out on the server.",
            }
            _write_job(cfg["bucket"], job_id, timed_out)
            job = timed_out

    response: dict[str, Any] = {
        "jobId": job_id,
        "status": job.get("status", "unknown"),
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
            response[field] = job[field]

    if job.get("status") == "done" and job.get("s3Key"):
        filename = job.get("filename") or "media.mp4"
        utf8_filename = job.get("utf8Filename") or filename
        disposition = build_content_disposition(filename, utf8_filename)
        download_url = get_s3_client().generate_presigned_url(
            "get_object",
            Params={
                "Bucket": cfg["bucket"],
                "Key": job["s3Key"],
                "ResponseContentDisposition": disposition,
                "ResponseContentType": job.get("contentType", "application/octet-stream"),
            },
            ExpiresIn=cfg["presigned_ttl_sec"],
        )
        response["downloadUrl"] = download_url
        response["expiresIn"] = cfg["presigned_ttl_sec"]

    return _json_response(200, response)


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    if event.get("_healthcheck") is True:
        return _handle_healthcheck()

    if event.get("_worker") is True:
        return _handle_worker(event)

    http = event.get("requestContext", {}).get("http", {})
    method = str(http.get("method", "")).upper()
    path = str(event.get("rawPath", ""))

    if method == "POST" and path == "/jobs":
        return _handle_create_job(event, context)

    if method == "GET" and path.startswith("/jobs/"):
        raw_job_id = path[len("/jobs/") :]
        return _handle_get_job(raw_job_id)

    return _error_response(404, "NOT_FOUND", "Route not found.")
