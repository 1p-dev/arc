# Audio test fixtures

`chromium-recording-no-duration.webm`: a real browser recording, not a synthetic file. Recorded on 16 Dec 2026 with Chromium's own `MediaRecorder` (`audio/webm;codecs=opus`, HeadlessChrome 149, fake microphone tone so it holds no voice), 2 s long. Like every Chrome, Brave or Edge voice note, its WebM is written as a live stream: the segment has an unknown size and the container states no duration, so ffprobe reports `"format": {}`. Its header bytes match a real Brave voice note's. FFmpeg's packet copy measures it at about 1.98 s.

`librispeech-6930-76324-0013.wav`: real spoken English utterance (`4.04 s`, 16 kHz mono 16-bit PCM WAV, ~126 KB) from the LibriSpeech `test-clean` corpus (OpenSLR SLR12, speaker `6930`, utterance `6930-76324-0013`: "It can't hurt anything I'm sure for we won't disturb things at all"). Licence: CC BY 4.0.
