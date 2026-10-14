---
name: podcast-distribution
parent: podcast-core
description: "RSS metadata that survives validators, titles/descriptions that get tapped in-app, and China's platform-type-vs-universal-client distribution map — including the content-review trap on RSS submission."
metadata: {"player-one": {"emoji": "📡", "always": false}}
disable-model-invocation: true
---

# Distribution & RSS metadata

podcast-core makes the feed canonical. This is what breaks at the validator and at the China border — the parts that aren't in the obvious docs.

## RSS gotchas that actually bite

- `<enclosure length>` is bytes, and it must be accurate. A wrong byte count doesn't fail validation loudly — it causes silent download/seek failures in some players. Re-stamp length whenever the audio is re-encoded, not just when the URL changes.
- MIME must be `audio/mpeg` for MP3 — `audio/mp3` is a common, invalid value that gets episodes dropped. M4A/MP4 use `audio/x-m4a` / `video/mp4`.
- Two GUIDs, two failure modes. Episode `<guid>` with `isPermaLink="false"` must never change — if it does, Apple treats every old episode as a brand-new duplicate. Channel-level `<podcast:guid>` is a UUIDv5 of the feed URL (protocol and trailing slash stripped, namespace `ead4c236-bf58-58c6-a2c6-a6b28d128cb6`); it travels with the show across hosts and preserves identity on migration. Set it once, carry it forever.
- Asymmetric platform behavior: Apple's Connect validator rejects the **whole feed** on one bad item; Spotify **silently drops** the individual failing episode and keeps the rest. A Spotify gap with no error is almost always a per-episode tag problem, not a feed-wide one.
- Enclosure URLs hate redirects: www↔non-www and HTTP↔HTTPS bouncing and long redirect chains on the media URL cause intermittent fetch failures. Keep the final media URL stable and direct.
- Artwork hard floor: below 1400×1400 is rejected outright (3000×3000 is the recommended ceiling), square, JPEG/PNG, sRGB, file extension matching real type, and the host must answer HTTP HEAD. Feeds over ~512KB get truncated — cap the feed at the most recent 100–300 items, don't ship the full back-catalog inline.

## Titles & descriptions

- The unit of discovery is one line in a scrolling app list. Front-load the hook/guest/topic; "Ep. 47 –" as a prefix wastes the only scannable real estate. Episode number, if needed, goes at the end.
- Description is indexed and shown in-app — it is not the show notes. One tight value-forward paragraph with the guest named; link out for depth.

## China: the real model is platform-type vs universal-client

China banned generic 泛用型 (universal RSS) clients. **Xiaoyuzhou survives precisely because it reviews content** — submitting a valid RSS feed is necessary but not sufficient; a feed touching mainland-sensitive topics gets blocked even when the XML is perfect. The contract is not "RSS works / doesn't work" — it's "who ingests your existing RSS" vs "where you must natively upload to even get an RSS link."

| Platform | Type | How you get on it |
|---|---|---|
| Xiaoyuzhou | RSS-ingesting client | Submit feed + claim show; ~24h content review |
| NetEase Cloud Music | RSS-ingesting (newer) | "RSS 快捷入驻" — onboard an existing feed, no manual upload |
| Qingting | RSS-ingesting | Feed submission (episodes only, not live) |
| Ximalaya | Platform-type | Create album + ≥1 approved free episode → *they* mint your RSS link |
| Lizhi | Platform-type | Native upload; UGC/live-audio oriented |

So Ximalaya/Lizhi are upload-first by nature — you publish there to obtain a feed, not the reverse. Plan those native uploads into the release checklist; they never sync themselves. China-friendly hosting (Typlog, Xiaoyuzhou Hosting) matters because Western host URLs can be slow or unreachable behind the firewall, breaking the enclosure fetch silently.

Go deeper: the Podcast Standards Project PSP-1 spec (github.com/Podcast-Standards-Project) for authoritative tag/GUID rules, and pekingnology.com "U.S. podcasters thrive, and the Chinese are just getting started" for the 2024+ platform-gatekeeper reality.
