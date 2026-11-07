---
name: sherpa-onnx-tts
description: "Run local, offline text-to-speech with sherpa-onnx (no cloud). Activate when the user says: offline text to speech, local TTS, speak without the cloud, set up sherpa TTS. Produces spoken audio."
tier: deferred
tags: [tts, speech, sherpa, offline, local, voice, onnx]
metadata:
  {
    "player-one":
      {
        "emoji": "🔉",
        "summary": "Offline, local text-to-speech with sherpa-onnx, with no cloud call. For a request to speak or read aloud without the cloud, or to set up sherpa TTS; ElevenLabs speech is `sag` and narration with delivery control is `voiceover`.",
        "os": ["darwin", "linux", "win32"],
        "requires": { "env": ["SHERPA_ONNX_RUNTIME_DIR", "SHERPA_ONNX_MODEL_DIR"] },
        "install":
          [
            {
              "id": "download-runtime-macos",
              "kind": "download",
              "os": ["darwin"],
              "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.12.23/sherpa-onnx-v1.12.23-osx-universal2-shared.tar.bz2",
              "archive": "tar.bz2",
              "extract": true,
              "stripComponents": 1,
              "targetDir": "runtime",
              "label": "Download sherpa-onnx runtime (macOS)",
            },
            {
              "id": "download-runtime-linux-x64",
              "kind": "download",
              "os": ["linux"],
              "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.12.23/sherpa-onnx-v1.12.23-linux-x64-shared.tar.bz2",
              "archive": "tar.bz2",
              "extract": true,
              "stripComponents": 1,
              "targetDir": "runtime",
              "label": "Download sherpa-onnx runtime (Linux x64)",
            },
            {
              "id": "download-runtime-win-x64",
              "kind": "download",
              "os": ["win32"],
              "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.12.23/sherpa-onnx-v1.12.23-win-x64-shared.tar.bz2",
              "archive": "tar.bz2",
              "extract": true,
              "stripComponents": 1,
              "targetDir": "runtime",
              "label": "Download sherpa-onnx runtime (Windows x64)",
            },
            {
              "id": "download-model-lessac",
              "kind": "download",
              "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-high.tar.bz2",
              "archive": "tar.bz2",
              "extract": true,
              "targetDir": "models",
              "label": "Download Piper en_US lessac (high)",
            },
          ],
      },
  }
---

# sherpa-onnx-tts

Local TTS using the sherpa-onnx offline CLI.

## Install

1. Download the runtime for your OS (extracts into `<tools dir>/sherpa-onnx-tts/runtime`)
2. Download a voice model (extracts into `<tools dir>/sherpa-onnx-tts/models`)

`<tools dir>` is the persistent tools directory named in your system prompt (`$PLAYER_ONE_TOOLS`,
otherwise `tools/` under the State directory). Do not write a `~` path: the values below go
into `1p.json` verbatim and nothing expands a tilde -- use the absolute path.

Set the skill's env in config (see the `config-skills` skill for the safe way to
edit `skills.entries.*`):

```json5
{
  skills: {
    entries: {
      "sherpa-onnx-tts": {
        env: {
          // absolute paths -- substitute your instance's tools dir for <tools dir>
          SHERPA_ONNX_RUNTIME_DIR: "<tools dir>/sherpa-onnx-tts/runtime",
          SHERPA_ONNX_MODEL_DIR: "<tools dir>/sherpa-onnx-tts/models/vits-piper-en_US-lessac-high",
        },
      },
    },
  },
}
```

The wrapper lives in this skill folder. Run it directly, or add the wrapper to PATH:

```bash
export PATH="{baseDir}/bin:$PATH"
```

## Usage

```bash
{baseDir}/bin/sherpa-onnx-tts -o ./tts.wav "Hello from local TTS."
```

Notes:

- Pick a different model from the sherpa-onnx `tts-models` release if you want another voice.
- If the model dir has multiple `.onnx` files, set `SHERPA_ONNX_MODEL_FILE` or pass `--model-file`.
- You can also pass `--tokens-file` or `--data-dir` to override the defaults.
- Windows: run `node {baseDir}\\bin\\sherpa-onnx-tts -o tts.wav "Hello from local TTS."`
