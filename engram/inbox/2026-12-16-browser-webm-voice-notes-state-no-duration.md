# Browser WebM voice notes state no duration

A voice note recorded with `MediaRecorder` in Chrome, Brave or Edge (`audio/webm;codecs=opus`) is written as a live stream: the WebM segment has an unknown size and no Duration element, so ffprobe reports `"format": {}` and no stream duration. FFmpeg still reads it as valid Opus.

On 16 Dec 2026 every voice note sent while an agent was replying failed in the chat queue: `probeAudioSource` (`runtime/src/media-understanding/long-audio.ts`) required a stated duration, so the queue's preprocessor marked the item `malformed_audio` ("Workspace attachment is not valid audio") and paused the queue. The idle `agent` path never probes duration, so the same recording worked when the agent was idle.

Fix: when ffprobe finds an audio stream but no duration, `probeAudioSource` measures it with a packet copy to FFmpeg's null muxer (`-c copy -f null -progress pipe:1`), capped with `-t` one second past the caller's limit and bounded by `LONG_AUDIO_MEASURE_TIMEOUT_MS`. Measured cost: a 2 h Opus WebM in 2.2 s at 15 MB RSS; a 4.6 s voice note in about 15 ms. Seeking for long-audio segments (`-ss`) works on these cue-less files too (checked on a 2 h file).

The test fixture `runtime/src/media-understanding/test-fixtures/chromium-recording-no-duration.webm` is a real Chromium `MediaRecorder` file with a fake-microphone tone, not a person's voice. The CI runners have no FFmpeg, so the tests that run FFmpeg skip there; the always-run tests use ffprobe and FFmpeg output captured from a real Brave voice note.
