# Audio test fixtures

`chromium-recording-no-duration.webm`: a real browser recording, not a synthetic file. Recorded on 16 Dec 2026 with Chromium's own `MediaRecorder` (`audio/webm;codecs=opus`, HeadlessChrome 149, fake microphone tone so it holds no voice), 2 s long. Like every Chrome, Brave or Edge voice note, its WebM is written as a live stream: the segment has an unknown size and the container states no duration, so ffprobe reports `"format": {}`. Its header bytes match a real Brave voice note's. FFmpeg's packet copy measures it at about 1.98 s.
