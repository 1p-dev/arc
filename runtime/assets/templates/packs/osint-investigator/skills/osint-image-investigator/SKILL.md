---
name: osint-image-investigator
parent: osint-core
description: Verify images and video by provenance and physics, not by trusting metadata or AI-detector scores.
metadata: {"player-one": {"emoji": "📸", "always": false}}
disable-model-invocation: true
---

The job is almost never "is this manipulated?" — it's "is this old/recycled/out-of-context?" Recontextualized real footage outnumbers fakes by a wide margin. Establish *when and where it first appeared* before touching pixel forensics.

## Reverse search — engine choice is the whole game
- Run every distinctive frame through **Yandex, Google Lens, Bing, and TinEye** — they index different webs. Yandex is strongest on Russian/Eastern-European/regional content and on *faces and places* (true visual similarity, not just exact-copy matching), so it surfaces crops, mirrors, and re-encodes the others miss. TinEye does exact/near-duplicate only — its value is **sort by "Oldest"** to find first appearance.
- Engines match poorly across **mirroring, heavy crop, and added text/overlays**. Pre-edit: un-mirror, crop *into* the unique subject, strip captions/watermarks before searching. Mirrored footage betrays itself — look for backwards text on signs, badges, jerseys.
- For video: extract keyframes (InVID/WeVerify auto-fragments and pushes frames to all engines at once). Pull frames from start, middle, and end — viral clips are often trimmed from a longer original whose searchable moment is in the middle.

## Metadata — assume it's gone or lying
- Any social platform (Instagram, X, Facebook, WhatsApp, TikTok, LinkedIn) strips EXIF/XMP **and** C2PA manifests on upload — effectively 100% of the time. No GPS/timestamp on a downloaded social image means nothing.
- EXIF is trivially editable; a present timestamp is a claim, not evidence. Treat C2PA Content Credentials the same unless you verify the signing certificate chain — and absence is not guilt, since stripping is universal.

## Chronolocation/geolocation by physics — what actually corroborates
- **Shadows**: shadow-length-to-object-height ratio + shadow azimuth fixes sun elevation and bearing. Feed a candidate location/date into **SunCalc**; use Bellingcat's **Shadow Finder** to reverse a height:shadow ratio into all lat/lon where that geometry can occur at a given date+time. Gotchas: hemisphere flips shadow direction, and timestamps may be local-with-DST or UTC — resolve the offset before declaring a mismatch.
- **Weather as a clock**: cross-check visible conditions (snow, cloud cover, wet ground) against historical records (Wolfram|Alpha, meteostat) for the claimed place/date. A clear-sky shot on a day of recorded rain breaks the claim cheaply.

## AI-generated — detectors are unreliable; reason about physics
- Treat every "AI detector" score as a weak prior. CSIRO tested 16 leading detectors (2025); none held up across techniques. **ELA is largely theater** — JPEG-only, subjective, fooled by recompression. Don't lead with it.
- The durable tells are physical impossibilities a statistical model can't reason about: **inconsistent shadow/light directions** across the frame, **broken or absent reflections** (mirrors, water, glasses, eyes), and **geometry that doesn't close** — rooflines and window lines that disagree, melting background lattices, garbled fine text/logos at the frame edges. Hands and foreground sign text are now rendered well — *don't* rely on them.
- Strongest single signal of synthetic origin is still **no provenance**: zero earlier appearances, no source-account history, no corroborating real-world reference — suspect regardless of how clean the pixels look.

Go deeper: Bellingcat's Online Investigation Toolkit (bellingcat.gitbook.io/toolkit) for current tools; Bellingcat "Using the Sun and the Shadows for Geolocation" for the chronolocation method.
