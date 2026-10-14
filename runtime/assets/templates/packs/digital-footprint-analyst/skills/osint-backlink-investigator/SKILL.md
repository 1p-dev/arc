---
name: osint-backlink-investigator
parent: footprint-core
description: Link a target to hidden sites via shared trackers, infrastructure, and link-graph footprints — and read referral networks for coordination, not vanity metrics.
metadata: {"player-one":{"emoji":"🔗","always":false}}
disable-model-invocation: true
---

# Backlink & referral-graph investigation

The goal is attribution, not SEO scoring: prove two properties share an operator, or that a link network is coordinated. Treat every shared identifier as a hypothesis to corroborate, never a verdict.

## Tracker IDs — the highest-signal pivot (with a 2023 break)

Reverse-lookup of embedded analytics/ad IDs is the classic operator-linking move. The catch most write-ups miss: **Universal Analytics `UA-XXXXXXXX-N` stopped processing in July 2023 and is largely gone from live source.** Don't expect it on current pages — but it persists in Wayback/archive snapshots and old scrapes, so pull historical source, not just live.

What you actually find on live pages now and can reverse-lookup (DNSlytics, SpyOnWeb, Hacker Target, AnalyzeID):
- `G-XXXXXXXXXX` (GA4 measurement) — but GA4 IDs are **per-data-stream, not per-account**, so two sites with different G- IDs can still share one owner. Weaker linkage than old UA was.
- `pub-XXXXXXXXXXXXXXXX` (AdSense) and `ca-pub-` — account-level, so a shared `pub-` is strong attribution.
- `GTM-XXXXXXX`, `AW-`, `DC-`, Facebook Pixel `fbq` IDs, Hotjar/Clarity site IDs.

Gotchas: a marketing **agency reuses one tag across unrelated clients** (false cluster); reverse-lookup DBs mostly crawl the **homepage only** and refresh ~every 60 days, so an ID buried on inner pages or recently changed gets missed. Always cross-check 2+ services — match counts diverge wildly.

## Infrastructure pivots when trackers are clean

- **Favicon hash** (mmh3): compute it, query `http.favicon.hash:<hash>` on Shodan/Censys/FOFA. Best feature: it often exposes the **origin server behind Cloudflare/CDN** because the backend serves the same favicon unproxied — bypassing the thing meant to hide ownership.
- **TLS cert SANs**: one cert listing multiple domains in subjectAltName is direct co-ownership; pivot on cert fingerprint via crt.sh / Censys.
- Shared **nameservers + MX + SOA email**, reverse-IP neighbors on the same /24, and matching ASN. Discount these alone — shared budget hosting and CDNs produce huge false clusters. They corroborate; they don't prove.

## Reading a referral/link network as coordination

Don't score "toxicity" — look for the manufactured-network footprint (same checklist PBN builders try to defeat): registrations clustered in time, identical CMS theme+plugin fingerprint (BuiltWith/Wappalyzer), uniform outbound-link count and **exact-match commercial anchor text**, sites interlinking each other, and synchronized publishing schedules. Any one is innocent; the value is **several individually-innocent signals lining up across sites that claim to be strangers.** Spiky link velocity from many low-authority new domains at once = a campaign, not organic growth.

Record provenance for every hop (timestamp, archived source) — attribution claims die on appeal without it.

Go deeper: Bellingcat, "Unveiling Hidden Connections with Google Analytics IDs" (method + false-positive caveats); any current PBN-footprint checklist (e.g. InspireMe Labs) — read it inverted as the investigator's signal list.
