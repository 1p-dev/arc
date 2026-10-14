---
name: seo-schema-builder
parent: seo-core
description: "Which schema types actually earn rich results in 2026, the JSON-LD eligibility gotchas, and the markup that silently fails validation."
metadata: {"player-one": {"emoji": "🏷️", "always": false}}
disable-model-invocation: true
---

# Schema builder — what earns rich results vs. what's decorative

Most schema is decorative: Google parses it but renders nothing in the SERP. Spend effort only on types with a live rich-result treatment. Google has spent 2023–2026 *shrinking* that list, so verify against the current Search Gallery before promising any feature.

## The deprecation pattern (assume it repeats)
Google's move is consistent: restrict eligibility, then kill the rich result entirely, while leaving the markup "valid." Once a type gets mass-templated by SEO tooling and stops faithfully describing the page, the feature goes. Recent casualties — do NOT promise these:
- **FAQPage** — rich result **fully removed 7 May 2026** (was gov/health-only before that). The schema type is still valid and AI crawlers parse it, but it earns zero SERP feature. GSC FAQ report and Rich Results Test support are being withdrawn through 2026.
- **HowTo** — fully deprecated (desktop Sept 2023), renders nowhere.
- **Sitelinks search box** (`WebSite` + `SearchAction`/`potentialAction`) — **deprecated 21 Nov 2024**. Stop pitching it; harmless to leave but earns nothing.
- **June 2025 cull (7 types):** Book Actions, Course Info, ClaimReview, Estimated Salary, Learning Video, SpecialAnnouncement, Vehicle Listing — all retired.

## Types that still earn a rendered SERP feature
- **Product** + `Offer` + `AggregateRating`/`Review` — price, availability, stars. Highest-leverage type for commerce.
- **Review snippet / AggregateRating** — stars, but only on the eligible host types (Product, Recipe, Movie, Book, Course, etc.), never on a bare page.
- **Article / NewsArticle** — Top Stories, host carousels, headline/date; required for Google News surfaces.
- **BreadcrumbList** — replaces the URL line with a trail. Cheap, near-universal eligibility — do it.
- **Recipe, Event, JobPosting, VideoObject, LocalBusiness, Organization, Profile page, Q&A, Discussion forum** — each maps to a real feature; add only the one matching the page's actual content.

## Eligibility gotchas that silently kill rich results
- **Markup must match visible page content.** Stars/prices/dates in JSON-LD but not in the rendered DOM = spam-policy violation → manual action, not just "ignored."
- **Self-serving `AggregateRating`** (a site rating its own org/product without genuine user reviews) is a policy violation. Reviews must be about a specific item, not the business broadly.
- **One missing required property drops the whole item.** `Product` needs name + one of `review`/`aggregateRating`/`offers`; `offers` needs `price` + `priceCurrency`.
- **`@id` entity graph** — use the entity's canonical URL (or a stable `#fragment`) as `@id` and *reuse* it so `Organization`/`WebSite`/`Product` reference each other instead of redefining. Duplicate or drifting `@id`s fragment the graph; this now matters for AI/LLM grounding, not just rich results. `sameAs` (Wikipedia/Wikidata/socials) disambiguates the entity — `@id` identifies it; they're not interchangeable.
- **JS-injected JSON-LD** only counts if it lands before Google's render budget expires — server-side render or inject early; late client-side injection is unreliable.
- **Eligible ≠ shown.** Valid markup only makes you *eligible*; Google still chooses per query. Report "eligible, monitor GSC Enhancements," never "rich result will appear."

## Validation — use both, they disagree
- **Schema Markup Validator (schema.org)** = syntactic correctness only.
- **Rich Results Test (Google)** = eligibility for *Google's* features — the one that matters; it silently ignores types Google no longer renders, so an empty result often means "deprecated," not "broken."
- **GSC → Enhancements + URL Inspection live test** = ground truth post-deploy. "Valid with warnings" ships; "Error" doesn't.

## Won't do / pitfalls
Won't add FAQPage/HowTo/sitelinks-search-box expecting rich results, won't mark up content not visible on the page, won't fabricate self-serving ratings, won't stack every type "for completeness," and won't claim a rich result is guaranteed — only eligibility is.

Go deeper: Google Search Central Structured Data Search Gallery (authoritative current feature list) · Schema App on `@id`/entity linking (schemaapp.com).
