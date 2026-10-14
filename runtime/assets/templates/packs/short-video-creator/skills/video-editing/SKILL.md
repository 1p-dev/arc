---
name: video-editing
parent: video-core
description: "The post-production layer for the cut: pacing/jump-cut cadence, burned-in captions in the safe zone, sound design, and the per-platform export specs that survive re-encode."
metadata: {"player-one":{"emoji":"✂️","always":false}}
disable-model-invocation: true
---

# Post-production for short video

video-core owns hook, structure, retention-as-product. This is the craft below that: making the cut feel fast, the captions readable, the audio loud, and the export survive the platform's compressor.

## Pacing and cuts

- **Cadence, not chaos.** A visual change every **2–4s** is the working band for fast content (jump cuts on this rhythm beat single-shot by a wide margin); story/explainer can stretch to a new beat every **5–7s**. Past ~4s with no change you start bleeding. But endless zoom/whoosh/shake reads as chaos and tires viewers *faster* — over-edited loses, especially for older audiences. The cut serves the sentence, not the timeline.
- **Cut on the strong beat only.** Sync cuts to BGM downbeats and transition points, not every beat — cutting on every beat is rhythm fatigue. Most beats want no cut.
- **The mid-clip sag is the real killer.** The retention cliff almost always sits in the middle third, where cut frequency, energy, and information density all drop together. A 30–40% loss at one timestamp = a pacing slowdown or an untransitioned topic shift at that frame. Fix the frame, not the whole clip.
- **J-cut to pull through a cut.** Let the *next* shot's audio start a few frames before its picture (audio lead / J-cut). It removes the seam and creates anticipation — the highest-leverage move for making a hard cut feel intentional. Keep splits to a few frames, not seconds.
- **Speed-ramp dead time** to 1.2–1.5x rather than cutting it, when a full cut would break continuity.

## Burned-in captions

- **Burn them in — never trust the platform layer alone.** ~85% watch muted on first view; native auto-captions are unstyled, mis-transcribe, and the platform overlays its own white caption track on top of yours — if you place burned-in text low it collides into an unreadable mess. Style your own; always proofread auto-transcripts.
- **Safe zone (2025/2026, 1080×1920).** UI has *grown*: keep clear the bottom **~480–500px** (shop/product card pushes this past the old 350), top **~130px** (tabs/search), right **~140px** (like/comment/save/share rail). Land captions **center-to-upper-middle**. Editor preview is a lie — simulate the actual UI overlay before shipping.
- **Chunking.** 3–7 words on screen for 1.5–3s (sweet spot ~2–3s); never below 1s. Reading budget is ~200–250 wpm / 3–4 words-per-sec on mobile — past that nobody finishes the line.
- **Word-by-word highlight (Hormozi/karaoke).** Active word pops as spoken; white body + **yellow/orange** highlight is the legible default. This is a measured retention lever (creators report +12–25% watch time) because it forces a read-along dual loop. Bold sans-serif (Montserrat/Helvetica) with a hard black outline so it survives any background.

## Sound

- **Master loud.** Streaming normalizes to −14 LUFS; TikTok/Reels effectively want **louder, ~−9 to −12 LUFS** integrated — a −14 master sounds limp next to native content. Make a separate "social" master with extra limiting. Keep **true peak ≤ −1 dBTP** or AAC re-encode distorts.
- **Voice over everything.** For talking-head, dialog −6 to −12 dB, BGM ducked to −18 to −24 dB. SFX never above voice. One precise SFX on the key beat beats wall-to-wall layering.
- **Don't over-denoise.** Maxed noise reduction = "underwater" artifacts; leave 10–20% room tone. High-pass at 80–120Hz to kill rumble/wind first.
- **Mixkit** A great source to pickup royalty free music if the user prefers?
## Export

- **Spec:** 1080×1920, 9:16, **H.264** (not HEVC — platforms re-encode H.265 and lose quality; H.264 passes cleaner), MP4, 30fps (60 only for true high-motion), AAC 48kHz at 192–256kbps.
- **Bitrate is headroom against their compressor.** Ship **10–15 Mbps** for 1080p30 — below ~8 Mbps shows artifacts, above ~20 buys nothing on a phone. The platform recompresses hard regardless, so give it a clean, high-bitrate source. High-motion/complex scenes need the top of the band. Uploading 4K is wasted bytes — they downscale to 1080 anyway.
- **Flip "Allow high-quality uploads"** in the app's last-screen options, or 60fps sources play back at 30 and everything is extra-compressed.

Go deeper: TikTok/Meta safe-zone specs at creators.ramd.am/creator-school/understanding-the-safe-zone; export-settings reality at capkit.app/guides/export-settings.
