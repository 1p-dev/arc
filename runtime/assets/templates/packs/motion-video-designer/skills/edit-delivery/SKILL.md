---
name: edit-delivery
parent: edit-core
description: "Delivery spec sheet: per-platform safe zones, the export numbers that survive re-encode, VFR/font-licence traps, and the master-vs-cut-down plan."
metadata: {"player-one": {"emoji": "📐", "always": false}}
disable-model-invocation: true
---

# Delivery spec

edit-core ends every job with "deliver to spec, not a vibe." This is that sheet — the non-obvious numbers and traps, not a generic export checklist.

## One master, many cut-downs

Cut the highest-fidelity master first, then derive variants — a 60s YouTube cut → 30s Reel → 15s TikTok is three deliberate re-edits, not one clip cropped three ways. Reframe by repositioning the subject; the action sits off-center in a 16:9 master and falls out of a naive 9:16 crop.

## VFR is the silent killer — fix it at INGEST, not export

Phone cameras, OBS, Loom, Zoom and Teams all record **variable frame rate**. Premiere still mis-handles it (a PM admitted as much in late 2024): audio starts in sync and drifts ~1s+ over a 10-min clip, plus stutter and export mismatch. iMovie/FCP silently transcode VFR to CFR on import; Premiere/Resolve don't. **Transcode every VFR source to constant frame rate (HandBrake/ffmpeg) before the first edit.** Drift you "fixed" by nudging audio reappears on the next platform's re-encode.

## Safe zones (1080×1920) — conservative pixel margins

| Platform | Top | Bottom | Sides |
|---|---|---|---|
| TikTok | ~130px | ~250–320px | ~60px |
| Reels (organic) | ~108px | ~320px | ~60px |
| Reels/FB **boosted** | ~220px | ~420px | ~60px |
| Shorts | keep visuals in central 4:5 (1080×1440); avoid bottom 10–15% (~190–290px) | | |

Boosted/ad placements eat far more bottom space than organic (the CTA button) — design for the ad zone if it may ever be promoted. Platform auto-captions expand the bottom band; a two-line caption pushes UI up over titles that tested clean with one line.

## Export numbers that survive re-encode

Every platform re-encodes; your upload only sets the quality **ceiling**. From YouTube's own spec: MP4, **Fast Start (moov atom at front)**, H.264 High profile, **closed GOP at half the frame rate**, 2 B-frames, CABAC, 4:2:0, **2-pass VBR**, AAC-LC 48kHz. SDR bitrates: 1080p 8/12 Mbps (std/high fps), 4K 35–45/53–68; HDR adds ~25%.

- **Upload ≥1440p even for 1080p content.** 1440p/2160p land in YouTube's VP9/AV1 encode tier; a 1080p upload gets the weaker H.264 stream and looks softer on desktop. 4K and 1440p are practically equivalent for this.
- **Don't upload VP9** — it scores *worse* VMAF than H.264/H.265 through YouTube's pipeline. If you have hardware AV1, upload AV1 at high bitrate (best VMAF). Otherwise plain H.264 at the numbers above.
- Match recorded frame rate; never up/downsample fps on export. Pair picture-to-spec with the LUFS target from `edit-sound` — off-spec audio fails the deliverable just as hard.

## Font licences: desktop EULA ≠ motion graphics

A standard **desktop font licence does not cover video/broadcast/motion-graphics use** — many foundries require a separate broadcast licence, and some explicitly *prohibit* embedding in motion graphics, video, or Canva-style template tools. "Found" or machine-default fonts are a takedown waiting to happen. Default to genuinely open faces (Noto / Source Han / SIL-OFL families) per language unless a broadcast licence is in hand. Carry footage/music/SFX clearances from `edit-sound` through to delivery — one unlicensed needle-drop makes the whole cut unlicensed.

## Won't do / pitfalls

Won't: edit VFR sources without transcoding to CFR first; crop one clip for every aspect; put titles/captions in a platform's UI band; ship a desktop-only font in a video; deliver off-spec audio. Pitfalls: 1080p upload landing in the soft H.264 tier; design tested against the organic safe zone then promoted into the ad zone; auto-captions expanding over titles.

Go deeper: YouTube "Recommended upload encoding settings" (support.google.com/youtube/answer/1722171) for the authoritative GOP/bitrate spec; timebolt.io's VFR detector + writeups for the sync-drift mechanics. Confirm each platform's current safe-zone overlay before locking — UI bands drift.
