---
name: osint-website-analyst
parent: footprint-core
description: "Live website intel — pulling archives, headers, tech-stack, and content-over-time the way an analyst does it, not the way the tool blog says."
metadata: {"player-one": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# Live website intelligence

footprint-core already gave you capture-before-analyse, two-source verification, and the infra pivots (RDAP, passive DNS, crt.sh, ASN). This is what's specific to working a live site over time.

## Archives — the parts people get wrong

- **Drive the CDX API, not the calendar UI.** `web.archive.org/cdx/search/cdx?url=site.com/*&output=json` lists every captured URL — including pages deleted from the live site. Narrow with `from=`/`to=` (14-digit `yyyyMMddhhmmss`), keep one row per change with `collapse=digest`, and isolate live captures with `filter=statuscode:200` (drops the 301/302/404 noise the UI silently shows). `matchType=prefix` for a path, `matchType=domain` to sweep subdomains.
- **Fetch raw with the `id_` suffix:** `web.archive.org/web/{ts}id_/{url}`. Without it the archive rewrites every link, injects its toolbar JS, and corrupts binaries — you end up diffing Wayback's chrome, not the page. This is the single most common archival mistake.
- **A 404 in the index is a finding, not a dead end** — it dates when something was pulled. Anchor on a real-world event timestamp and grab the snapshot immediately before it.
- **robots.txt is retroactive and silent.** A rule added today removes years of public snapshots from Wayback. Gone-from-Wayback ≠ never-archived: cross-check archive.today, which ignores robots.txt, runs JS, and captures on-demand (so it holds the deleted tweet/post the crawler never saw). Different archives, different blind spots — use both.

## Headers & tech stack — directional, not proof

- Treat Wappalyzer/BuiltWith as leads. Header and `script-src` matches (Cloudflare, Shopify, Stripe) are near-certain; HTML-body fingerprints false-positive constantly (a tutorial mentioning a framework trips them). Confirm from the actual response, not the badge.
- **CF-Ray colo is the visitor's nearest datacenter, not the origin's location** — it tells you nothing about where the server sits. `X-Powered-By`, framework cookies (`laravel_session`, `django`, `ci_session`), and error-page stack traces (poke a wrong HTTP method) are the higher-signal tells.
- **Favicon MMH3 hash → Shodan `http.favicon.hash:` finds every host serving the same icon** — clusters staging boxes, admin panels, and origin servers behind a CDN that share branding. One of the strongest infra pivots most analysts skip.

## Cross-site attribution via embedded IDs

The account segment of a legacy `UA-XXXXXXXX-N` Analytics ID is shared across all of one owner's properties — reverse-lookup it (DNSlytics, SpyOnWeb) to surface sibling sites. **But UA sunset July 2024:** GA4 `G-` IDs are per-stream and don't carry that grouping, so the live pivot has moved to **GTM container IDs (`GTM-XXXX`)** and AdSense `pub-` IDs. For dead UA links, mine *historical* page source from Wayback — the ID outlives the tag on the live page.

## Content over time

Diff two raw `id_` captures, not rendered pages — boilerplate and ad slots churn every crawl and drown the real edit. What moves the needle: a silently changed claim, a removed name/disclaimer, a swapped contact or payment detail. Correlate the change window to an outside event; that timing is usually the story.

Go deeper: Intel 471 "All the OSINT You Can Get From a Single Webpage Request"; EBU/Bellingcat Spotlight "Advanced Wayback Machine and archival OSINT".
