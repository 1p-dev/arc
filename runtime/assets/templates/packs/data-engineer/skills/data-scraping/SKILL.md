---
name: data-scraping
parent: data-core
description: "Extraction from hostile sources — fingerprint coherence, the browser→HTTP handoff, and catching silent structure drift before it corrupts the table."
metadata: {"player-one": {"emoji": "🕷️", "always": false}}
disable-model-invocation: true
---

# Scraping — sources that fingerprint you and restructure under you

data-core owns immutable raw landing, idempotency, contracts. Don't repeat it. This is the field experience for the three things that actually break scrapers in 2025/26: getting blocked, rendering cost, and silent drift.

## Coherence beats any single trick
Modern anti-bot (Cloudflare, Akamai, DataDome) doesn't pass/fail one signal — it scores a weighted trust aggregate and challenges below a threshold. The fatal mistake is fixing one layer in isolation. Your **TLS fingerprint (JA3/JA4), HTTP/2 SETTINGS frame, header order, JS environment, and IP/ASN must all tell the same story.** A "Chrome 124" User-Agent over Python `requests` is dead on arrival: `requests` emits OpenSSL's JA3, alphabetizes headers, and sends a Go/Python HTTP/2 frame — every layer contradicts the UA. Vendors moved to **JA4/JA4H in 2024–25**; matching only JA3 now reads as "wrong-shape Chrome." First upgrade for a blocked Python scraper: `curl_cffi` (impersonates Chrome/Firefox TLS+HTTP2); `httpx` over `requests` because it preserves header order. Verify against tls.peet.ws and diff vs a real Chrome run. Missing `sec-fetch-*`/`sec-ch-ua` headers, or a US IP sending `de-DE` Accept-Language, each contradict the story.

## The behavioral layer is the one you can't fingerprint past
DataDome/Kasada run per-site behavioral ML (DataDome: ~85k customer-specific models). They catch scrapers whose fingerprint is perfect but whose *timing* is machine-like — constant intervals, linear mouse paths, zero interaction telemetry. You rarely win this on rendered pages. So don't fight it: **solve the expensive JS challenge once with a stealth browser, harvest the clearance cookie (`_abck`, `cf_clearance`, `ak_bmsc`), then inject it into a fast HTTP client and crawl.** Those cookies stay valid for days (Akamai `_abck` sometimes longer). This is the highest-leverage pattern at scale — the browser is for trust acquisition, not bulk fetching.

## Rendering is the cost sink — avoid it structurally
A headless browser is 10–100x a plain fetch and the scaling bottleneck. Before writing one selector, open the network tab for the **JSON/XHR API the page already calls** — stabler, paginated, no DOM. Only render when content is genuinely client-side; signals it is: a sparse HTML body relative to total size with framework markers (`id="root"`, `data-reactroot`, `ng-app`) or a loading spinner. On real headless, `navigator.webdriver` and CDP exposure leak you — patched binaries (camoufox) beat JS monkey-patching, which leaves its own detectable seams.

## Proxies: the rotation policy is the bug, not the pool
Per-request rotation on a *stateful* flow (login, pagination, cart) breaks cookie continuity and triggers re-challenge — use a **sticky session** held for the whole flow; per-request is only for independent, stateless fetches. In 2025/26 **concurrency-per-IP matters as much as request rate**: keep 1–3 simultaneous connections per sticky IP (rarely >5), spread load across many IPs. Match the IP's geo to your Accept-Language and timezone, or the story breaks anyway.

## Silent drift corrupts; hard drift just stops
A hard break throws — you notice. The dangerous one is **silent: the selector matches nothing, returns null, the run goes green with zero rows, and you write NULLs for a week.** Defend with shape assertions *per run*: expected fields present, row count in band, value-plausibility (a float field that suddenly parses the header label `"Price"` is drift). Alert on a zero/low-yield run as a hard failure. LLM "self-healing" selectors are real but only as a *proposer*: it suggests candidates, deterministic code sandboxes each against live HTML, type/range-validates, promotes the first that passes, escalates to human on exhaustion — treat its output like a PR from an intern. It fixes a moved field; it does nothing when you're blocked. Keep the two problems separate.

## Won't do
Won't fix one fingerprint layer and call it stealthed · won't render when an XHR endpoint exists · won't per-request-rotate a logged-in session · won't trust an LLM-repaired selector unvalidated · won't let a zero-yield green run pass as success.

Go deeper: TheWebScrapingClub scraping-wiki (per-vendor entity notes — Akamai `_abck`, sensor data); Scrapfly anti-bot bypass posts (JA3/JA4, Akamai/DataDome internals).
