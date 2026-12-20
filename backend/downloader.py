"""Core validation and yt-dlp download helpers for YouTube and Instagram."""

from __future__ import annotations

import os
import re
import unicodedata
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, urlparse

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
THUMBNAIL_EXTENSIONS = frozenset({".webp", ".jpg", ".jpeg", ".png"})

UUID4_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
UNSAFE_FILENAME_RE = re.compile(r'[^a-zA-Z0-9._\- ]+')


class ValidationError(ValueError):
    """Raised when user input fails validation."""


class DownloadError(RuntimeError):
    """Raised when media extraction or download fails."""


def validate_url(raw_url: Any) -> str:
    """Validate URL strictly against SSRF risks and platform allowlist."""
    if not isinstance(raw_url, str):
        raise ValidationError("URL inválida.")

    url = raw_url.strip()
    if not url:
        raise ValidationError("Informe uma URL.")
    if len(url) > MAX_URL_LENGTH:
        raise ValidationError("URL muito longa.")
    if any(ch.isspace() for ch in url):
        raise ValidationError("URL não pode conter espaços.")

    parsed = urlparse(url)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValidationError("Apenas URLs http/https são permitidas.")
    if parsed.username or parsed.password:
        raise ValidationError("URLs com credenciais embutidas não são permitidas.")

    hostname = (parsed.hostname or "").lower().rstrip(".")
    if hostname not in ALLOWED_HOSTNAMES:
        raise ValidationError(
            "Plataforma não suportada. Use YouTube, Instagram, TikTok, X, Reddit, Vimeo ou SoundCloud."
        )

    if not parsed.path or parsed.path == "/":
        raise ValidationError("Informe o link direto de um vídeo, short, reel ou faixa.")

    return url


def parse_timestamp(raw: Any) -> float | None:
    """Parse optional timestamp (seconds, MM:SS, or HH:MM:SS) into seconds."""
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise ValidationError("Tempo de recorte inválido.")
    if isinstance(raw, (int, float)):
        val = float(raw)
        if not (0 <= val <= MAX_TIMESTAMP_SEC):
            raise ValidationError("Tempo de recorte fora do limite permitido.")
        return val
    if not isinstance(raw, str):
        raise ValidationError("Tempo de recorte inválido.")

    text = raw.strip()
    if not text:
        return None

    # Plain numeric seconds (e.g. "90" or "90.5")
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        val = float(text)
        if val > MAX_TIMESTAMP_SEC:
            raise ValidationError("Tempo de recorte fora do limite permitido.")
        return val

    # MM:SS or HH:MM:SS
    parts = text.split(":")
    if len(parts) == 2:
        if not (re.fullmatch(r"\d{1,3}", parts[0]) and re.fullmatch(r"[0-5]\d", parts[1])):
            raise ValidationError("Use o formato MM:SS ou HH:MM:SS (ex: 01:15).")
        val = float(int(parts[0]) * 60 + int(parts[1]))
    elif len(parts) == 3:
        if not (
            re.fullmatch(r"\d{1,2}", parts[0])
            and re.fullmatch(r"[0-5]\d", parts[1])
            and re.fullmatch(r"[0-5]\d", parts[2])
        ):
            raise ValidationError("Use o formato MM:SS ou HH:MM:SS (ex: 01:02:30).")
        val = float(int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2]))
    else:
        raise ValidationError("Use o formato MM:SS ou HH:MM:SS (ex: 01:15).")

    if val > MAX_TIMESTAMP_SEC:
        raise ValidationError("Tempo de recorte fora do limite permitido.")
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
            raise ValidationError("O tempo final deve ser maior que o tempo inicial.")
        if (end_sec - start_sec) > max_duration_sec:
            mins = max_duration_sec // 60
            raise ValidationError(
                f"O trecho selecionado excede a duração máxima ({mins} min)."
            )

    return start_sec, end_sec


def validate_format(raw_fmt: Any) -> str:
    if not isinstance(raw_fmt, str):
        raise ValidationError("Formato inválido.")
    fmt = raw_fmt.strip().lower()
    if fmt not in ALLOWED_FORMATS:
        raise ValidationError("Formato deve ser 'mp4' ou 'mp3'.")
    return fmt


def validate_quality(raw_quality: Any) -> str:
    if raw_quality is None or raw_quality == "":
        return "best"
    if not isinstance(raw_quality, str):
        raise ValidationError("Qualidade inválida.")
    quality = raw_quality.strip().lower()
    if quality not in ALLOWED_QUALITIES:
        raise ValidationError("Qualidade deve ser 'best', '1080', '720' ou '480'.")
    return quality


def validate_job_id(raw_job_id: Any) -> str:
    if not isinstance(raw_job_id, str):
        raise ValidationError("ID de job inválido.")
    job_id = raw_job_id.strip().lower()
    if not UUID4_RE.fullmatch(job_id):
        raise ValidationError("ID de job inválido.")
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


def classify_error_message(exc: Exception) -> str:
    """Convert raw yt-dlp/network errors into concise, user-friendly Portuguese messages."""
    msg = str(exc)
    lower = msg.lower()

    if (
        "sign in to confirm" in lower
        or "not a bot" in lower
        or "login required" in lower
        or "cookies" in lower
        or "rate-limit reached" in lower
        or "checkpoint" in lower
    ):
        return (
            "A plataforma bloqueou o IP do servidor ou exigiu login. "
            "Envie ou atualize um arquivo config/cookies.txt (de conta descartável) no bucket S3."
        )
    if "requested format is not available" in lower:
        return (
            "Não foi possível extrair os formatos deste vídeo "
            "(tente outra qualidade ou atualize os cookies)."
        )
    if "private video" in lower or "this video is private" in lower:
        return "Este conteúdo é privado ou indisponível."
    if (
        "video unavailable" in lower
        or "this video is not available" in lower
        or "content isn't available" in lower
    ):
        return "Vídeo indisponível ou removido."
    if "larger than max-filesize" in lower or "file is larger than" in lower:
        return "O arquivo excede o limite máximo permitido."
    if "live" in lower and ("not supported" in lower or "duração" in lower):
        return "Transmissões ao vivo não são suportadas."
    if "duração" in lower:
        return msg
    return "Não foi possível baixar este link. Verifique se é público e válido."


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

    target_dir = Path(work_dir)
    target_dir.mkdir(parents=True, exist_ok=True)

    ydl_opts: dict[str, Any] = {
        "outtmpl": str(target_dir / "output.%(ext)s"),
        "noplaylist": True,
        "quiet": False,
        "no_warnings": False,
        "noprogress": True,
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

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(validated_url, download=True)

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
