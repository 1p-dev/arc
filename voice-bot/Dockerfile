FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONPATH=/app/src

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        curl \
        ffmpeg \
        libgl1 \
        libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install -r requirements.txt

ARG BUILD_VERSION=0.0.0
# CI passes the release tag; bare-metal/server builds fall back to a
# build-time dev stamp so the version is never a bare 0.0.0.
RUN if [ "${BUILD_VERSION}" = "0.0.0" ]; then BV="0.0.0-dev.$(date -u +%Y%m%d%H%M)"; else BV="${BUILD_VERSION}"; fi     && printf '{"version":"%s","builtAt":"%s"}' "$BV" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /app/build-info.json

COPY src ./src
COPY assets ./assets

EXPOSE 7860

CMD ["uvicorn", "voice_bot.app:app", "--host", "0.0.0.0", "--port", "7860", "--timeout-graceful-shutdown", "3"]
