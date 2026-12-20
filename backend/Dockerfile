FROM public.ecr.aws/lambda/python:3.12

ARG TARGETARCH

# Install minimal runtime tools
RUN dnf install -y tar xz && \
    dnf clean all && \
    rm -rf /var/cache/dnf

# Install Deno (default JS runtime automatically detected by yt-dlp for YouTube EJS challenges)
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) DENO_ARCH="aarch64" ;; \
      amd64) DENO_ARCH="x86_64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/denoland/deno/releases/latest/download/deno-${DENO_ARCH}-unknown-linux-gnu.zip" -o /tmp/deno.zip; \
    python3 -m zipfile -e /tmp/deno.zip /tmp/deno; \
    install -m 0755 /tmp/deno/deno /usr/local/bin/deno; \
    rm -rf /tmp/deno /tmp/deno.zip; \
    /usr/local/bin/deno --version

# AWS Lambda filesystem is read-only outside /tmp
ENV DENO_DIR=/tmp/deno
ENV XDG_CACHE_HOME=/tmp/.cache

# Install static ffmpeg/ffprobe matching the build target architecture
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) FFMPEG_ARCH="linuxarm64" ;; \
      amd64) FFMPEG_ARCH="linux64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-${FFMPEG_ARCH}-gpl.tar.xz" -o /tmp/ffmpeg.tar.xz; \
    mkdir -p /tmp/ffmpeg; \
    tar -xJf /tmp/ffmpeg.tar.xz -C /tmp/ffmpeg --strip-components=1; \
    install -m 0755 /tmp/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg; \
    install -m 0755 /tmp/ffmpeg/bin/ffprobe /usr/local/bin/ffprobe; \
    rm -rf /tmp/ffmpeg /tmp/ffmpeg.tar.xz

COPY requirements.txt ${LAMBDA_TASK_ROOT}/
RUN pip install --no-cache-dir -r ${LAMBDA_TASK_ROOT}/requirements.txt

COPY downloader.py handler.py local_server.py ${LAMBDA_TASK_ROOT}/

CMD ["handler.lambda_handler"]
