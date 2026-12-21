"""Core validation and yt-dlp download helpers for YouTube and Instagram."""

from __future__ import annotations

import contextlib
import ipaddress
import logging
import os
import re
import socket
import threading
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, urljoin, urlparse

logger = logging.getLogger(__name__)

ALLOWED_HOSTNAMES = frozenset(
    {
        # YouTube
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtu.be",
        "www.youtu.be",
        # Instagram
        "instagram.com",
        "www.instagram.com",
        "m.instagram.com",
        # TikTok
        "tiktok.com",
        "www.tiktok.com",
        "m.tiktok.com",
        "vm.tiktok.com",
        "vt.tiktok.com",
        # X / Twitter
        "x.com",
        "www.x.com",
        "mobile.x.com",
        "twitter.com",
        "www.twitter.com",
        "mobile.twitter.com",
        # Reddit
        "reddit.com",
        "www.reddit.com",
        "old.reddit.com",
        "m.reddit.com",
        "v.redd.it",
        "redd.it",
        # Vimeo
        "vimeo.com",
        "www.vimeo.com",
        "player.vimeo.com",
        # SoundCloud
        "soundcloud.com",
        "www.soundcloud.com",
        "m.soundcloud.com",
        "on.soundcloud.com",
    }
)

ALLOWED_FORMATS = frozenset({"mp4", "mp3"})
ALLOWED_QUALITIES = frozenset({"best", "1080", "720", "480"})
MAX_URL_LENGTH = 2048
MAX_TIMESTAMP_SEC = 86400
MAX_REDIRECTS = 5
REDIRECT_STATUS_CODES = frozenset({301, 302, 303, 307, 308})
THUMBNAIL_EXTENSIONS = frozenset({".webp", ".jpg", ".jpeg", ".png"})

_dns_guard_lock = threading.Lock()
_dns_guard_state = threading.local()
_orig_getaddrinfo: Callable[..., list[Any]] | None = None

UUID4_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
UNSAFE_FILENAME_RE = re.compile(r'[^a-zA-Z0-9._\- ]+')


class ValidationError(ValueError):
    """Raised when user input fails validation."""

    def __init__(
        self,
        message: str,
        code: str = "VALIDATION_ERROR",
        params: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.params = params or {}


class DownloadError(RuntimeError):
    """Raised when media extraction or download fails."""


def is_public_ip(ip_str: str) -> bool:
    """Return True only when ip_str is a strictly global, routable IP address."""
    raw = str(ip_str or "").strip()
    if "%" in raw:
        raw = raw.split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False

    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped

    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    ):
        return False
    return True


def validate_public_host(
    hostname: str,
    resolver: Callable[..., list[Any]] | None = None,
) -> list[str]:
    """Ensure hostname resolves exclusively to public, non-reserved IP addresses."""
    clean_host = (hostname or "").strip().lower().rstrip(".")
    if not clean_host:
        raise ValidationError("Invalid URL host.", code="INVALID_URL")

    # Reject literal non-public IPs directly before DNS lookup.
    try:
        ipaddress.ip_address(clean_host.split("%", 1)[0])
    except ValueError:
        pass
    else:
        if not is_public_ip(clean_host):
            raise ValidationError(
                "Blocked private or non-public destination.",
                code="PRIVATE_IP_FORBIDDEN",
            )
        return [clean_host]

    lookup = resolver or socket.getaddrinfo
    try:
        infos = lookup(clean_host, None, type=socket.SOCK_STREAM)
    except (socket.gaierror, OSError) as exc:
        raise ValidationError("Could not resolve host.", code="UNRESOLVABLE_HOST") from exc

    ips: list[str] = []
    seen: set[str] = set()
    for info in infos:
        sockaddr = info[4] if len(info) > 4 else ()
        if not sockaddr:
            continue
        ip_str = str(sockaddr[0])
        if ip_str not in seen:
            seen.add(ip_str)
            ips.append(ip_str)

    if not ips:
        raise ValidationError("Could not resolve host.", code="UNRESOLVABLE_HOST")

    for ip_str in ips:
        if not is_public_ip(ip_str):
            raise ValidationError(
                "Blocked private or non-public destination.",
                code="PRIVATE_IP_FORBIDDEN",
            )
    return ips


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Prevent urllib from following redirects automatically."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


def validate_redirect_chain(
    url: str,
    resolver: Callable[..., list[Any]] | None = None,
    opener: Any | None = None,
    max_redirects: int = MAX_REDIRECTS,
    timeout: int = 10,
) -> str:
    """Validate initial URL and every HTTP redirect hop against SSRF risks."""
    current_url = validate_url(url)
    http_opener = opener or urllib.request.build_opener(_NoRedirectHandler)

    for hop in range(max_redirects + 1):
        parsed = urlparse(current_url)
        hostname = (parsed.hostname or "").lower().rstrip(".")
        validate_public_host(hostname, resolver=resolver)

        req = urllib.request.Request(
            current_url,
            method="HEAD",
            headers={"User-Agent": "Mozilla/5.0"},
        )
        try:
            resp = http_opener.open(req, timeout=timeout)
            try:
                status = getattr(resp, "status", 200)
                if status in REDIRECT_STATUS_CODES:
                    location = resp.headers.get("Location")
                else:
                    return current_url
            finally:
                close_fn = getattr(resp, "close", None)
                if callable(close_fn):
                    try:
                        close_fn()
                    except Exception:
                        pass
        except urllib.error.HTTPError as err:
            try:
                if err.code not in REDIRECT_STATUS_CODES:
                    return current_url
                location = err.headers.get("Location") if err.headers else None
            finally:
                if getattr(err, "fp", None) is not None:
                    try:
                        err.close()
                    except Exception:
                        pass
        except (urllib.error.URLError, TimeoutError, OSError):
            # DNS check already passed; strict CDNs sometimes refuse HEAD probes.
            return current_url

        if not location:
            return current_url
        if hop >= max_redirects:
            raise ValidationError("Too many redirects.", code="REDIRECT_FORBIDDEN")

        next_url = urljoin(current_url, location)
        try:
            current_url = validate_url(next_url)
        except ValidationError as exc:
            raise ValidationError(
                "Redirect target is not allowed.",
                code="REDIRECT_FORBIDDEN",
            ) from exc

    raise ValidationError("Too many redirects.", code="REDIRECT_FORBIDDEN")


def _guarded_getaddrinfo(
    host: Any,
    port: Any,
    family: int = 0,
    type: int = 0,  # noqa: A002
    proto: int = 0,
    flags: int = 0,
) -> list[Any]:
    assert _orig_getaddrinfo is not None
    results = _orig_getaddrinfo(host, port, family, type, proto, flags)
    if getattr(_dns_guard_state, "enabled", False):
        for info in results:
            sockaddr = info[4] if len(info) > 4 else ()
            if sockaddr and not is_public_ip(str(sockaddr[0])):
                raise ValidationError(
                    "Blocked private or non-public destination.",
                    code="PRIVATE_IP_FORBIDDEN",
                )
    return results


@contextlib.contextmanager
def public_ip_only_guard() -> Any:
    """Thread-local runtime guard blocking DNS resolutions to non-public IPs."""
    global _orig_getaddrinfo
    with _dns_guard_lock:
        if _orig_getaddrinfo is None:
            _orig_getaddrinfo = socket.getaddrinfo
            socket.getaddrinfo = _guarded_getaddrinfo  # type: ignore[assignment]

    prev = getattr(_dns_guard_state, "enabled", False)
    _dns_guard_state.enabled = True
    try:
        yield
    finally:
        _dns_guard_state.enabled = prev


def validate_url(raw_url: Any) -> str:
    """Validate URL strictly against SSRF risks and platform allowlist."""
    if not isinstance(raw_url, str):
        raise ValidationError("Invalid URL.", code="INVALID_URL")

    url = raw_url.strip()
    if not url:
        raise ValidationError("Please provide a URL.", code="EMPTY_URL")
    if len(url) > MAX_URL_LENGTH:
        raise ValidationError("URL is too long.", code="URL_TOO_LONG")
    if any(ch.isspace() for ch in url):
        raise ValidationError("URL cannot contain spaces.", code="URL_HAS_SPACES")

    parsed = urlparse(url)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValidationError("Only http/https URLs are allowed.", code="INVALID_SCHEME")
    if parsed.username or parsed.password:
        raise ValidationError(
            "URLs with embedded credentials are not allowed.",
            code="URL_CREDENTIALS_FORBIDDEN",
        )
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValidationError("Invalid URL port.", code="INVALID_PORT") from exc
    if port not in (None, 80, 443):
        raise ValidationError("Only standard HTTP/HTTPS ports are allowed.", code="INVALID_PORT")

    hostname = (parsed.hostname or "").lower().rstrip(".")
    if hostname not in ALLOWED_HOSTNAMES:
        raise ValidationError(
            "Unsupported platform. Use YouTube, Instagram, TikTok, X, Reddit, Vimeo, or SoundCloud.",
            code="UNSUPPORTED_PLATFORM",
        )

    if not parsed.path or parsed.path == "/":
        raise ValidationError(
            "Provide the direct link to a video, short, reel, or track.",
            code="MISSING_MEDIA_PATH",
        )

    return url


def parse_timestamp(raw: Any) -> float | None:
    """Parse optional timestamp (seconds, MM:SS, or HH:MM:SS) into seconds."""
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise ValidationError("Invalid trim timestamp.", code="INVALID_TRIM_FORMAT")
    if isinstance(raw, (int, float)):
        val = float(raw)
        if not (0 <= val <= MAX_TIMESTAMP_SEC):
            raise ValidationError("Trim timestamp out of range.", code="INVALID_TRIM_FORMAT")
        return val
    if not isinstance(raw, str):
        raise ValidationError("Invalid trim timestamp.", code="INVALID_TRIM_FORMAT")

    text = raw.strip()
    if not text:
        return None

    # Plain numeric seconds (e.g. "90" or "90.5")
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        val = float(text)
        if val > MAX_TIMESTAMP_SEC:
            raise ValidationError("Trim timestamp out of range.", code="INVALID_TRIM_FORMAT")
        return val

    # MM:SS or HH:MM:SS
    parts = text.split(":")
    if len(parts) == 2:
        if not (re.fullmatch(r"\d{1,3}", parts[0]) and re.fullmatch(r"[0-5]\d", parts[1])):
            raise ValidationError(
                "Use MM:SS or HH:MM:SS format (e.g. 01:15).",
                code="INVALID_TRIM_FORMAT",
            )
        val = float(int(parts[0]) * 60 + int(parts[1]))
    elif len(parts) == 3:
        if not (
            re.fullmatch(r"\d{1,2}", parts[0])
            and re.fullmatch(r"[0-5]\d", parts[1])
            and re.fullmatch(r"[0-5]\d", parts[2])
        ):
            raise ValidationError(
                "Use MM:SS or HH:MM:SS format (e.g. 01:02:30).",
                code="INVALID_TRIM_FORMAT",
            )
        val = float(int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2]))
    else:
        raise ValidationError(
            "Use MM:SS or HH:MM:SS format (e.g. 01:15).",
            code="INVALID_TRIM_FORMAT",
        )

    if val > MAX_TIMESTAMP_SEC:
        raise ValidationError("Trim timestamp out of range.", code="INVALID_TRIM_FORMAT")
    return val


def validate_trim_range(
    raw_start: Any,
    raw_end: Any,
    max_duration_sec: int = 7200,
) -> tuple[float | None, float | None]:
    """Validate optional (start, end) clip range."""
    start_sec = parse_timestamp(raw_start)
    end_sec = parse_timestamp(raw_end)

    if start_sec is not None and end_sec is not None:
        if end_sec <= start_sec:
            raise ValidationError(
                "End time must be greater than start time.",
                code="INVALID_TRIM_RANGE",
            )
        if (end_sec - start_sec) > max_duration_sec:
            mins = max_duration_sec // 60
            raise ValidationError(
                f"Selected clip exceeds max duration ({mins} min).",
                code="TRIM_EXCEEDS_MAX_DURATION",
                params={"minutes": mins},
            )

    return start_sec, end_sec


def validate_format(raw_fmt: Any) -> str:
    if not isinstance(raw_fmt, str):
        raise ValidationError("Invalid format.", code="INVALID_FORMAT")
    fmt = raw_fmt.strip().lower()
    if fmt not in ALLOWED_FORMATS:
        raise ValidationError("Format must be 'mp4' or 'mp3'.", code="INVALID_FORMAT")
    return fmt


def validate_quality(raw_quality: Any) -> str:
    if raw_quality is None or raw_quality == "":
        return "best"
    if not isinstance(raw_quality, str):
        raise ValidationError("Invalid quality.", code="INVALID_QUALITY")
    quality = raw_quality.strip().lower()
    if quality not in ALLOWED_QUALITIES:
        raise ValidationError(
            "Quality must be 'best', '1080', '720', or '480'.",
            code="INVALID_QUALITY",
        )
    return quality


def validate_job_id(raw_job_id: Any) -> str:
    if not isinstance(raw_job_id, str):
        raise ValidationError("Invalid job ID.", code="INVALID_JOB_ID")
    job_id = raw_job_id.strip().lower()
    if not UUID4_RE.fullmatch(job_id):
        raise ValidationError("Invalid job ID.", code="INVALID_JOB_ID")
    return job_id


def sanitize_filename(title: str, ext: str, max_len: int = 100) -> tuple[str, str]:
    """Return (ascii_safe_filename, utf8_clean_filename) with the given extension."""
    clean_ext = ext.lstrip(".").lower()
    if clean_ext not in ALLOWED_FORMATS:
        clean_ext = "mp4"

    raw = (title or "media").strip()
    raw = re.sub(r"[\x00-\x1f\x7f/\\:*?\"<>|]+", " ", raw)
    raw = re.sub(r"\s+", " ", raw).strip(" .")
    if not raw:
        raw = "media"
    if len(raw) > max_len:
        raw = raw[:max_len].strip(" .")

    normalized = unicodedata.normalize("NFKD", raw)
    ascii_stem = normalized.encode("ascii", "ignore").decode("ascii")
    ascii_stem = UNSAFE_FILENAME_RE.sub("", ascii_stem)
    ascii_stem = re.sub(r"\s+", " ", ascii_stem).strip(" .-")
    if not ascii_stem:
        ascii_stem = "media"

    return f"{ascii_stem}.{clean_ext}", f"{raw}.{clean_ext}"


def build_content_disposition(ascii_name: str, utf8_name: str) -> str:
    encoded_utf8 = quote(utf8_name, safe="")
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{encoded_utf8}'


def classify_error(exc: Exception) -> tuple[str, str]:
    """Return (error_code, fallback_message) for raw yt-dlp/network errors."""
    msg = str(exc)
    lower = msg.lower()

    if isinstance(exc, ValidationError):
        return exc.code, msg

    if (
        "sign in to confirm" in lower
        or "not a bot" in lower
        or "login required" in lower
        or "cookies" in lower
        or "rate-limit reached" in lower
        or "checkpoint" in lower
    ):
        return (
            "BOT_OR_LOGIN_REQUIRED",
            "The platform blocked the server IP or required login. Upload or refresh config/cookies.txt in S3.",
        )
    if "requested format is not available" in lower:
        return (
            "FORMAT_UNAVAILABLE",
            "Could not extract formats for this video (try another quality or refresh cookies).",
        )
    if "private video" in lower or "this video is private" in lower:
        return ("PRIVATE_MEDIA", "This content is private or unavailable.")
    if (
        "video unavailable" in lower
        or "this video is not available" in lower
        or "content isn't available" in lower
    ):
        return ("MEDIA_UNAVAILABLE", "Media is unavailable or removed.")
    if "larger than max-filesize" in lower or "file is larger than" in lower:
        return ("FILE_TOO_LARGE", "The file exceeds the maximum allowed size.")
    if "live" in lower and ("not supported" in lower or "duração" in lower or "duration" in lower):
        return ("LIVE_NOT_SUPPORTED", "Livestreams are not supported.")
    if "duração" in lower or "exceeds max duration" in lower or "max duration" in lower:
        return ("DURATION_EXCEEDS_MAX", msg)
    return (
        "DOWNLOAD_FAILED",
        "Could not download this link. Verify it is public and valid.",
    )


def classify_error_message(exc: Exception) -> str:
    """Backward-compatible helper returning only the human-readable fallback message."""
    return classify_error(exc)[1]


def _build_mp4_format_selector(quality: str) -> str:
    # Prioritize H.264 (avc1) + AAC (mp4a) so videos save natively to iOS Photos.
    if quality == "best":
        return (
            "bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a][acodec^=mp4a]/"
            "bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/"
            "bestvideo[ext=mp4][vcodec^=avc1]+bestaudio/"
            "best[ext=mp4][vcodec^=avc1]/"
            "bestvideo[ext=mp4]+bestaudio[ext=m4a]/"
            "bestvideo+bestaudio/"
            "best[ext=mp4]/best"
        )
    height = int(quality)
    return (
        f"bestvideo[ext=mp4][vcodec^=avc1][height<={height}]+bestaudio[ext=m4a][acodec^=mp4a]/"
        f"bestvideo[vcodec^=avc1][height<={height}]+bestaudio[acodec^=mp4a]/"
        f"bestvideo[ext=mp4][vcodec^=avc1][height<={height}]+bestaudio/"
        f"best[ext=mp4][vcodec^=avc1][height<={height}]/"
        f"bestvideo[ext=mp4][height<={height}]+bestaudio[ext=m4a]/"
        f"bestvideo[height<={height}]+bestaudio/"
        f"best[ext=mp4][height<={height}]/best[height<={height}]/best"
    )


def _duration_filter(
    max_duration_sec: int,
    has_bounded_trim: bool = False,
) -> Callable[[dict[str, Any]], str | None]:
    def _match(info: dict[str, Any], *, incomplete: bool = False) -> str | None:
        if info.get("is_live"):
            return "Transmissões ao vivo não são suportadas."
        if not has_bounded_trim:
            duration = info.get("duration")
            if duration is not None and duration > max_duration_sec:
                mins = max_duration_sec // 60
                return f"O vídeo excede a duração máxima permitida ({mins} min)."
        return None

    return _match


def _find_downloaded_file(work_dir: Path, preferred_ext: str) -> Path:
    candidates = [
        p
        for p in work_dir.iterdir()
        if p.is_file()
        and p.name != "cookies.txt"
        and not p.name.endswith(".part")
        and p.suffix.lower() not in THUMBNAIL_EXTENSIONS
    ]
    if not candidates:
        raise DownloadError("Nenhum arquivo foi gerado após o download.")

    matching = [p for p in candidates if p.suffix.lower() == f".{preferred_ext}"]
    if matching:
        return max(matching, key=lambda p: p.stat().st_size)
    return max(candidates, key=lambda p: p.stat().st_size)


def download_media(
    url: str,
    fmt: str,
    quality: str,
    work_dir: str | Path,
    max_filesize_mb: int = 400,
    max_duration_sec: int = 7200,
    cookies_path: str | Path | None = None,
    start_sec: float | None = None,
    end_sec: float | None = None,
) -> dict[str, Any]:
    """Download and convert media from a validated URL into work_dir."""
    import yt_dlp  # Imported lazily so unit tests don't require yt-dlp installed.

    validated_url = validate_url(url)
    validated_fmt = validate_format(fmt)
    validated_quality = validate_quality(quality)
    validated_start, validated_end = validate_trim_range(
        start_sec, end_sec, max_duration_sec=max_duration_sec
    )
    has_trim = validated_start is not None or validated_end is not None
    has_bounded_trim = validated_end is not None

    validated_url = validate_redirect_chain(validated_url)

    target_dir = Path(work_dir)
    target_dir.mkdir(parents=True, exist_ok=True)

    ydl_opts: dict[str, Any] = {
        "outtmpl": str(target_dir / "output.%(ext)s"),
        "noplaylist": True,
        "quiet": False,
        "no_warnings": False,
        "noprogress": True,
        "allowed_extractors": ["default", "-generic"],
        "cachedir": str(target_dir / ".yt-dlp-cache"),
        "max_filesize": max_filesize_mb * 1024 * 1024,
        "match_filter": _duration_filter(
            max_duration_sec, has_bounded_trim=has_bounded_trim
        ),
        "socket_timeout": 30,
        "retries": 2,
        "fragment_retries": 2,
    }

    if has_trim:
        range_start = validated_start if validated_start is not None else 0.0
        range_end = validated_end if validated_end is not None else float("inf")
        ydl_opts["download_ranges"] = yt_dlp.utils.download_range_func(
            None, [(range_start, range_end)]
        )
        ydl_opts["force_keyframes_at_cuts"] = True

    if cookies_path and Path(cookies_path).is_file():
        ydl_opts["cookiefile"] = str(cookies_path)

    if validated_fmt == "mp3":
        ydl_opts["format"] = "bestaudio/best"
        ydl_opts["writethumbnail"] = True
        ydl_opts["postprocessors"] = [
            {
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": "192",
            },
            {
                "key": "FFmpegMetadata",
                "add_metadata": True,
            },
            {
                "key": "EmbedThumbnail",
                "already_have_thumbnail": False,
            },
        ]
        content_type = "audio/mpeg"
    else:
        ydl_opts["format"] = _build_mp4_format_selector(validated_quality)
        ydl_opts["merge_output_format"] = "mp4"
        content_type = "video/mp4"

    info: dict[str, Any] | None = None
    try:
        with public_ip_only_guard():
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(validated_url, download=True)
    except yt_dlp.utils.PostProcessingError as exc:
        # Fallback if EmbedThumbnail fails after the MP3 audio was already extracted.
        if validated_fmt == "mp3" and any(
            p.is_file() and p.suffix.lower() == ".mp3" for p in target_dir.iterdir()
        ):
            logger.warning("MP3 post-processing warning (continuing without cover): %s", exc)
            with public_ip_only_guard():
                with yt_dlp.YoutubeDL({**ydl_opts, "writethumbnail": False, "postprocessors": []}) as ydl:
                    info = ydl.extract_info(validated_url, download=False)
        else:
            raise

    if not info:
        raise DownloadError("Não foi possível obter informações do vídeo.")

    if "entries" in info and info["entries"]:
        info = info["entries"][0]

    filepath = _find_downloaded_file(target_dir, validated_fmt)
    filesize = filepath.stat().st_size
    if filesize > max_filesize_mb * 1024 * 1024:
        raise DownloadError("O arquivo excede o limite máximo permitido.")

    title = str(info.get("title") or "media")
    duration = info.get("duration")
    actual_ext = filepath.suffix.lstrip(".").lower() or validated_fmt
    if actual_ext != validated_fmt and validated_fmt == "mp4":
        content_type = "video/mp4"
    ascii_name, utf8_name = sanitize_filename(title, actual_ext)

    return {
        "filepath": str(filepath),
        "filename": ascii_name,
        "utf8_filename": utf8_name,
        "title": title,
        "duration": int(duration) if isinstance(duration, (int, float)) else None,
        "filesize": filesize,
        "format": actual_ext,
        "content_type": content_type,
    }
