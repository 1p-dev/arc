---
name: intel-product-watch
parent: intel-core
description: "Track a rival's products, pricing, packaging and releases from their own surfaces and archives — read the delta over time, including the plans they don't render."
metadata: {"player-one": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# Product, pricing & release watch

intel-core owns the KIQ gate, Admiralty grading, two-source rule and archive-on-contact. This is the surface craft for a rival's own properties — and the gotchas that make a naive watch wrong.

## The page lies; the source doesn't

- **The rendered pricing page is the marketing layer. The data behind it often carries plans the page won't show.** If they embed Stripe's `pricing-table` web component or any client-side plan fetch, the JSON response can list *every* price object — including ones flagged inactive or not displayed. View-source / network tab beats the toggle UI. Same for any `/api/.../plans`, `config.js`, or the `__NEXT_DATA__` hydration blob.
- **Pricing is A/B-tested and geo/segment-gated — your render is one of N.** Don't diff the painted page; you'll log experiment noise as a "price change." Pull the raw server HTML (curl, no JS), pin the experiment cookie so you get the same variant each run, and run a *separate* monitor per currency/region. Normalize to one currency before comparing. Treat a single-render delta as low-confidence until it holds across pulls.
- **`/docs`, OpenAPI specs, changelogs, status-page component lists and i18n string files ship the roadmap before the blog does.** A new API endpoint, a status-page component for an unannounced service, a translation key for a feature with no UI — those are pre-announcement. Watch these, not the press page.

## Unlinked ≠ unbuilt

`sitemap.xml` (chase the `sitemap_index` sub-maps — `product-sitemap.xml` etc.) and `robots.txt` list pages they've built but not yet promoted: a launch URL, a new pricing variant, a vertical landing page. Diff these in **text mode** (new lines = new URLs), not visual; for a priority rival, daily. Auto-fetch each new URL's H1 + price the moment it appears.

## Detect the delta, not the snapshot

The watch is change over time, and the *removal* is usually the louder signal:

- **A price/tier that disappears from the page → they're moving upmarket or about to raise; a new "Contact sales" wall or enterprise tier tends to follow.** Snapshot the baseline (entry price, tier ladder, what's behind the sales wall, monthly-vs-annual framing, per-tier feature gates), then diff on a cadence.
- **A change to the *value metric itself* (seat → usage/team/credit) is a strategy shift, not a price tweak** — it re-bases the whole expansion model. Flag it loud.
- **A tier-jump over ~100% between adjacent plans, or a quietly downgraded free tier / "grandfathered" note, is a packaging move** worth a finding on its own.
- **Wayback under-renders JS pricing pages — snapshots come back empty or stale.** Don't trust them as the historical baseline; capture your own rendered-HTML snapshot on contact (intel-core's rule), and confirm the archive actually holds the numbers before citing it.
- **Review velocity is a release tell:** a ~3× spike in a rival's G2/Capterra review rate over ~14 days usually maps to a launch or acquisition push; reviews also surface deprecations ("X is no longer offered") and roadmap doubt — corroboration for a delta you saw on their site. Hiring/exec signals behind a move → hand to `intel-signal-spotter`.

## Won't do

Report current pricing without the historical diff · trust one geo's render or one A/B variant · cite a Wayback snapshot you didn't confirm holds the data · pose as a prospect for a hidden quote · scrape behind an auth wall.

Go deeper: **monity.ai/guides — monitoring a competitor's sitemap.xml for new URLs**; **Stripe docs — embeddable pricing-table component** (shows what the client actually receives).
