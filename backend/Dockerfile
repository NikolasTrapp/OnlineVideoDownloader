FROM public.ecr.aws/lambda/python:3.12

ARG TARGETARCH
ARG DENO_VERSION=v2.9.9
ARG FFMPEG_TAG=autobuild-2026-11-29-21-54
ARG FFMPEG_PREFIX=ffmpeg-N-129398-gbfce5ca571

# Install minimal runtime tools
RUN dnf install -y tar xz && \
    dnf clean all && \
    rm -rf /var/cache/dnf

# Install pinned Deno binary with SHA-256 verification (default JS runtime for yt-dlp EJS challenges)
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) \
        DENO_ARCH="aarch64"; \
        DENO_SHA256="038787cef2029b4c8260abfea17bbfd7b7af2d62e023d4d629d0006848c36df1" ;; \
      amd64) \
        DENO_ARCH="x86_64"; \
        DENO_SHA256="96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/denoland/deno/releases/download/${DENO_VERSION}/deno-${DENO_ARCH}-unknown-linux-gnu.zip" -o /tmp/deno.zip; \
    python3 -c 'import hashlib, sys; expected, path = sys.argv[1], sys.argv[2]; actual = hashlib.sha256(open(path, "rb").read()).hexdigest(); assert actual == expected, f"SHA-256 mismatch: {actual} != {expected}"' "${DENO_SHA256}" /tmp/deno.zip; \
    python3 -m zipfile -e /tmp/deno.zip /tmp/deno; \
    install -m 0755 /tmp/deno/deno /usr/local/bin/deno; \
    rm -rf /tmp/deno /tmp/deno.zip; \
    /usr/local/bin/deno --version

# AWS Lambda filesystem is read-only outside /tmp
ENV DENO_DIR=/tmp/deno
ENV XDG_CACHE_HOME=/tmp/.cache

# Install pinned static ffmpeg/ffprobe with SHA-256 verification (monthly build retained 2 years)
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) \
        FFMPEG_ARCH="linuxarm64"; \
        FFMPEG_SHA256="e0d7d180d3dc3217f8ad353eac6026625ddc9aec1ecc7e85ee7d941c0adcaa64" ;; \
      amd64) \
        FFMPEG_ARCH="linux64"; \
        FFMPEG_SHA256="8240b858d18ef9a725072d457fe9042e1aa7a9d87256759fb5f845c14b9d5acb" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/${FFMPEG_TAG}/${FFMPEG_PREFIX}-${FFMPEG_ARCH}-gpl.tar.xz" -o /tmp/ffmpeg.tar.xz; \
    python3 -c 'import hashlib, sys; expected, path = sys.argv[1], sys.argv[2]; actual = hashlib.sha256(open(path, "rb").read()).hexdigest(); assert actual == expected, f"SHA-256 mismatch: {actual} != {expected}"' "${FFMPEG_SHA256}" /tmp/ffmpeg.tar.xz; \
    mkdir -p /tmp/ffmpeg; \
    tar -xJf /tmp/ffmpeg.tar.xz -C /tmp/ffmpeg --strip-components=1; \
    install -m 0755 /tmp/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg; \
    install -m 0755 /tmp/ffmpeg/bin/ffprobe /usr/local/bin/ffprobe; \
    rm -rf /tmp/ffmpeg /tmp/ffmpeg.tar.xz

ARG YTDLP_UPGRADE=false
COPY requirements.txt ${LAMBDA_TASK_ROOT}/
RUN pip install --no-cache-dir -r ${LAMBDA_TASK_ROOT}/requirements.txt && \
    if [ "${YTDLP_UPGRADE}" = "true" ]; then \
      pip install --no-cache-dir --upgrade "yt-dlp[default]"; \
    fi

COPY downloader.py handler.py local_server.py ${LAMBDA_TASK_ROOT}/

CMD ["handler.lambda_handler"]
