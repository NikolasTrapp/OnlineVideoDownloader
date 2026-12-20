FROM public.ecr.aws/lambda/python:3.12

ARG TARGETARCH

# Install minimal runtime tools (nodejs helps yt-dlp solve YouTube JS challenges)
RUN dnf install -y tar xz curl nodejs && \
    dnf clean all && \
    rm -rf /var/cache/dnf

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
