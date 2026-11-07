---
name: openai-whisper
description: "Transcribe audio to text locally with the Whisper CLI (no API key). Activate when the user says: transcribe this audio locally, run Whisper offline, speech to text without the cloud. Produces a text transcript."
tier: deferred
tags: [whisper, transcription, stt, speech, audio, offline, local]
homepage: https://openai.com/research/whisper
metadata:
  {
    "player-one":
      {
        "emoji": "🎤",
        "summary": "Transcribing audio to text locally with the Whisper CLI: no API key, nothing sent to the cloud. For a recording the user wants transcribed offline; the OpenAI cloud route is `openai-whisper-api`.",
        "requires": { "bins": ["whisper"] },
        "install":
          [
            {
              "id": "brew",
              "kind": "brew",
              "formula": "openai-whisper",
              "bins": ["whisper"],
              "label": "Install OpenAI Whisper (brew)",
            },
          ],
      },
  }
---

# Whisper (CLI)

Use `whisper` to transcribe audio locally.

Quick start

- `whisper /path/audio.mp3 --model medium --output_format txt --output_dir .`
- `whisper /path/audio.m4a --task translate --output_format srt`

Notes

- Models download to `~/.cache/whisper` on first run.
- `--model` defaults to `turbo` on this install.
- Use smaller models for speed, larger for accuracy.
