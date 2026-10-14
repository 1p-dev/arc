---
name: intel-source-verifier
parent: intel-core
description: "Geolocate, date, and authenticate contested media to Admiralty grade, then preserve a chain of custody that survives challenge."
metadata: {"player-one": {"emoji": "🔎", "always": false}}
disable-model-invocation: true
---

# Verifying contested media

intel-core owns the KIQ gate, two-source rule, and the A–F / 1–6 Admiralty split. This is the deep craft for when an artefact is load-bearing or disputed. Don't re-derive the basics.

## Reverse search: no single index exists

Run Google Lens, Yandex, and TinEye **in parallel** — each crawls a different slice of the web, so a miss in one is not absence. Division of labour practitioners actually rely on: Yandex for faces and Cyrillic/Eastern-European/Asian web (its FindClone-class face matching beats Google, which deliberately throttles face search); Google Lens for objects, landmarks, products; TinEye for the *earliest* crop/upload because it sorts by oldest. The goal is the original upload, not the viral repost — most "verification" failures are recycled media re-captioned. For video, search extracted frames, not just the thumbnail.

## Geolocation: cross-cut independent features

A caption or auto-geotag is a lead, never proof. Triangulate features that can't all be coincidentally faked: skyline/terrain profile, signage and language, road markings, antenna/utility patterns — against satellite + Street View. The sun is the most under-used tool: shadow **direction** gives camera azimuth (SunCalc / Bellingcat's Shadow Finder), and shadow **length vs. object height** gives sun elevation, which paired with a date constrains latitude. Use sun geometry first to *exclude* impossible zones before burning hours chasing false positives.

## Chronolocation: derive the time, don't trust the stamp

EXIF and platform timestamps are leads only — trivially edited, and most platforms (X, Facebook, Telegram) strip or rewrite EXIF on upload, so its *absence* means nothing. Real dating cross-references the physical record: historical weather (was it actually raining/snowing that day?), construction and foliage state via dated satellite imagery, and sun position. Shadow + known location + date yields a time window often tight to minutes. The upload time sets a hard "no later than" ceiling no edit can move.

## Authentication: detectors are evidence, not verdicts

As of 2025–26, off-the-shelf AI/deepfake detectors are unreliable on diffusion-generated media and degrade sharply after platform transcodes — they throw both false positives (real footage flagged synthetic) and false negatives, so a confidence score never decides a case alone. C2PA/watermark provenance is real but adoption is near-zero in the wild; absence proves nothing. What still moves the needle: localized inspection (which *region* shows synthesis tells — composited faces, outpainted edges), physics violations (impossible shadows, reflections, morphing hands), and frequency/temporal inconsistency across frames. Treat any uncorroborated single image as unverified regardless of how clean it looks.

## Chain of custody that survives challenge

Archive on contact to **multiple** services (Wayback + archive.today) plus a local capture — single archives get taken down or themselves get challenged. Hash the captured file with SHA-256 *at acquisition* and log it; the hash is what proves non-alteration, and per ISO/IEC 27037 the capture (not the live link) is the evidence. Keep an append-only log of who/when/how-found. If a finding could be contested legally or publicly, the whole process must be independently reconstructable from that log — and note US FRE 707 (2025) now puts AI-derived conclusions under expert-evidence scrutiny, so document tooling and confidence honestly.

## Won't do

Treat EXIF/caption/geotag as proof · read a stripped-EXIF absence as suspicious · accept one reverse-search engine's miss as absence · let an AI-detector score stand as a verdict · present a repost as the original · ship a contested finding without a multi-archive, SHA-256-hashed capture and a reconstructable log.

Go deeper: Bellingcat, *Using the Sun and the Shadows for Geolocation* (bellingcat.com/resources) and GIJN, *Reporter's Guide to Detecting AI-Generated Content* (gijn.org/resource).
