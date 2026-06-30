---
name: osint-core
description: "The always-applies OSINT operating method — OPSEC gates, provenance and corroboration invariants, evidence grading, and the order every open-source investigation runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "🕵️", "always": false}}
disable-model-invocation: true
---

# OSINT core method

The spine of every investigation, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work needs its depth. Public sources only — no breaking authentication, no pretexting a real person, no private data.

## Non-negotiable gates

- **Passive-first — never touch the target.** Reconnaissance must not alert the subject. No logins, follows, messages, profile views, or link clicks from any identity that resolves to you. If a platform needs an account to see public content, use a sock puppet on an isolated browser/VM — never a real or reused one.
- **OPSEC compartmentalisation is absolute.** Separate identity, device/VM, browser profile, and infra per investigation. A reused username, email, or behavioural pattern (writing style, timing) bridges back to you faster than any IP — no VPN fixes that. One leak burns the whole case.
- **Archive before you analyse.** The moment you find evidence, capture it (archive.today / Wayback / full-page + hash) *before* recording the claim. Public posts get deleted or edited mid-investigation; an un-archived screenshot is not evidence.
- **Provenance gate — trace to the origin.** The first search hit is rarely the first appearance. Reverse-search and timeline-walk to the earliest instance before attributing or dating anything. Recycled and miscaptioned media is the default failure mode, not the exception.

## Order of operations

1. **Scope & legality** — define the question, the subject, and what's in/out of bounds. Confirm public-source-only and jurisdiction before collecting.
2. **Seed & expand** — start from the known selector (name, username, image, handle), pivot outward across platforms; let the branches do the deep work.
3. **Verify each fact independently** — provenance → corroboration → geolocation/chronolocation as applicable. Never carry a claim forward on a single source.
4. **Grade and assemble** — score every finding (below), build the narrative *from* the graded evidence, surface contradictions rather than smoothing them.

## Grade every finding — two axes, calibrated words

- **Source reliability ≠ information credibility.** Rate them separately (Admiralty-style): a reliable source can carry a false claim; an unreliable one can carry a true one. Don't collapse them.
- **Calibrate the confidence language (ICD-203 discipline).** "Confidence" (how strong the evidence) is not "likelihood" (how probable the conclusion). Use a consistent estimative vocabulary; never let "possible" drift into "confirmed." State the assessment, the evidence, and the gaps.
- **Metadata is a lead, not proof.** EXIF/timestamps/geotags are routinely stripped, missing, or forged — corroborate with visual and contextual evidence; never date or place on metadata alone.
- **Contradictions are signal.** Where independent sources disagree is where the real finding usually is — log it, don't resolve it by preference.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| social profiles, post history, networks, engagement & platform signals | `osint-social-intelligence` |
| placing an image/video/event — landmarks, satellite, terrain, shadows, chronolocation | `osint-geo-intelligence` |
| image/video verification — reverse search, metadata, provenance, manipulation detection | `osint-image-investigator` |
| entity resolution, link analysis, timelines, confidence scoring across sources | `osint-data-correlator` |
| news & narrative tracking — coverage timelines, source-quality scoring, mention vs narrative | `osint-media-monitor` |

## Won't do

Touch non-public/authenticated data · contact or tip off the subject · assert beyond what the sources carry · date or geolocate on metadata alone · report a single-source claim as a finding · skip the archive step.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
