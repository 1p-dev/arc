---
name: video-frames
description: "Extract single frames from videos with ffmpeg. Activate when the user says: extract frames from a video, screenshot a video, grab a still, pull thumbnails from a video. Produces image files."
tier: deferred
tags: [video, frames, ffmpeg, extract, clip, thumbnail]
homepage: https://ffmpeg.org
metadata:
  {
    "player-one":
      {
        "emoji": "🎬",
        "summary": "Extracting a still frame or thumbnail image from a video file with ffmpeg, at a timestamp or frame number. For requests to grab a frame, screenshot a moment in a video or pull a thumbnail. Its script saves single images only; it does not cut or edit clips.",
        "requires": { "bins": ["ffmpeg"] },
        "install":
          [
            {
              "id": "brew",
              "kind": "brew",
              "formula": "ffmpeg",
              "bins": ["ffmpeg"],
              "label": "Install ffmpeg (brew)",
            },
          ],
      },
  }
---

# Video Frames (ffmpeg)

Extract a single frame from a video, or create quick thumbnails for inspection.

## Quick start

First frame:

```bash
{baseDir}/scripts/frame.sh /path/to/video.mp4 --out /tmp/player-one/managed/frame.jpg
```

At a timestamp:

```bash
{baseDir}/scripts/frame.sh /path/to/video.mp4 --time 00:00:10 --out /tmp/player-one/managed/frame-10s.jpg
```

## Notes

- Prefer `--time` for “what is happening around here?”.
- Use a `.jpg` for quick share; use `.png` for crisp UI frames.
