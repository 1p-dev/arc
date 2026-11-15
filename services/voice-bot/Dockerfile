FROM python:3.12-slim

# HF_HUB_DISABLE_TELEMETRY: huggingface_hub (transitive via pipecat) phones home
# to huggingface.co by default; no code path exercises it today, so this is
# defensive hardening.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONPATH=/app/src \
    HF_HUB_DISABLE_TELEMETRY=1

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
# Version stamp. CI release builds -- the images rolled to k8s -- pass the git
# release tag (e.g. 0.3.23). Every other build leaves the bare 0.0.0 sentinel;
# version.py renders that as a date-stamp dev build (M.D.HHMM), matching the
# search-indexer. We do NOT bake a fabricated dev stamp into the file here, so
# the dev-version logic lives in one place (version.py). builtAt always records
# the real build time. See voice-bot/src/voice_bot/version.py.
RUN printf '{"version":"%s","builtAt":"%s"}' "${BUILD_VERSION}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /app/build-info.json

COPY src ./src
COPY assets ./assets

# Import the modules that use Pipecat, so a Pipecat bump that moved something the
# voice-bot uses fails the image build rather than every call. Pipecat's
# sentence splitting needs no data download (sentencex since Pipecat 1.12;
# the NLTK punkt_tab step for issue #93 went with it).
RUN python -c "import voice_bot.bot, voice_bot.elevenlabs_dialogue"

EXPOSE 7860

CMD ["uvicorn", "voice_bot.app:app", "--host", "0.0.0.0", "--port", "7860", "--timeout-graceful-shutdown", "3"]
