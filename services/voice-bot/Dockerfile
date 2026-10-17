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

# Pipecat's sentence aggregation (match_endofsentence, used on every TTS
# response) tokenizes with NLTK and needs the punkt_tab data at runtime.
# Without it every ElevenLabs voice reply fails with "Resource 'punkt_tab'
# not found" (issue #93). Bake it into the image; /usr/local/share/nltk_data
# is on NLTK's default search path, and NLTK_DATA pins it explicitly.
# raise_on_error=True instead of `python -m nltk.downloader`: the CLI falls
# into an interactive "Retry? [n/y/e]" prompt on any install error, which
# EOFErrors in a non-interactive build; raise_on_error fails fast instead.
# The second command asserts the data actually resolves, so a bad download
# fails the build rather than resurfacing as a runtime voice failure.
ENV NLTK_DATA=/usr/local/share/nltk_data
RUN python -c "import nltk; nltk.download('punkt_tab', download_dir='/usr/local/share/nltk_data', raise_on_error=True)" \
    && python -c "import nltk.data; nltk.data.find('tokenizers/punkt_tab/english/')"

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

# providers patches Pipecat at import so Fast voice can read OpenAI's session
# reply for gpt-transcribe, and raises if a Pipecat bump has moved what it
# patches (#12). The app imports providers on startup, so that raise would
# stop the whole voice-bot, chained calls included. Importing it here fails
# the image build instead.
RUN python -c "import voice_bot.providers"

EXPOSE 7860

CMD ["uvicorn", "voice_bot.app:app", "--host", "0.0.0.0", "--port", "7860", "--timeout-graceful-shutdown", "3"]
