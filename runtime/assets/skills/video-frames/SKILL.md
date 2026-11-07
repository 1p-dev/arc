---
name: video-frames
description: "Extract frames or short clips from videos with ffmpeg. Activate when the user says: extract frames from a video, grab a clip, screenshot a video, pull thumbnails from a video. Produces image/clip files."
tier: deferred
tags: [video, frames, ffmpeg, extract, clip, thumbnail]
homepage: https://ffmpeg.org
metadata:
  {
    "player-one":
      {
        "emoji": "🎬",
        "summary": "Extracting single frames, thumbnails or short clips from a video file with ffmpeg. For requests to grab a frame, pull thumbnails or cut a clip from an existing video.",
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
