---
name: osint-social-intelligence
parent: osint-core
description: "Platform-specific social signals — account-age decoding, cross-platform attribution, post-history recovery, and coordination detection."
metadata: {"player-one": {"emoji": "📱", "always": false}}
disable-model-invocation: true
---

# Social platform intelligence

Core covers OPSEC, archiving, provenance, grading. This is the platform layer: the signals that move the needle and the traps that don't.

## Pivot on IDs, not handles — handles lie

- The **numeric/internal ID is the identity; the @handle is a label** the user can change. Always pull the ID from page source/API and pin pivots to it. A renamed account keeps its ID; a recycled handle gets a new one. On X, decode the **17+ digit user ID as a Snowflake** (epoch 1288834974657 ms, `>>22`) to read the **exact account-creation instant** — but only for accounts made ~2020+; older accounts had sequential IDs that don't decode. Same trick dates any tweet from its status ID.
- Account creation date is the single highest-value cheap signal: a "long-standing" persona whose ID decodes to last month is the whole finding.

## Username enumeration is a lead generator, not proof

- Tools differ by *how* they confirm: Sherlock checks **HTTP status only** (noisy — reserved/"username taken" pages read as hits); **Maigret/WhatsMyName parse page content** (far fewer false positives, WhatsMyName via hand-curated rules). Run more than one; each misses sites the others catch.
- A handle match proves an account exists, **not who owns it** — ~59% of people reuse usernames, so collisions are common on short/common handles. Promote a match to a *link* only with corroborating selectors: same profile photo (reverse-search it), bio-text overlap, or overlapping follower sets. Test variants systematically (`jsmith92` → `j.smith92`, `jsmith_92`, `jsmith1992`); handle *style* tracks user type (gamer numbers/underscores vs. professional name-formats).

## Post history & the dead-tooling reality (2025/2026)

- The Twint/GetOldTweets era is **over** — X auth-walls and rate-limits killed unauthenticated scraping; Nitter instances now need real session tokens (use a redirector like Twiiit to find a live one, expect flakiness). For IG/TikTok recon, anonymous front-ends (Imginn, GreatFon for stories without a view-receipt) **also serve as OPSEC** — no logged-in view, no algorithmic contamination.
- **Deleted ≠ gone, but recovery is narrow.** A deleted post 404s and drops from search/API instantly; survivors live only in pre-deletion captures — Wayback, archive.today, frozen sets (Politwoops no longer ingests), or third-party caches (~40–60% hit rate on recent deletions). This is why core's archive-first rule is load-bearing here.

## Read the network and the clock, not the follower count

- **Reply/interaction graph > follower list.** Who they consistently @-reply, quote, and get replied by reveals the real circle; follower counts are vanity and buyable. Map mutual, recurring interaction.
- **Posting-time histogram leaks home timezone** — plot hour-of-day in UTC; the dead zone (sleep) is usually ~02:00–06:00 *local*, which back-solves the offset. Then cross-check against the profile's claimed location; mismatch is a finding. Watch for two clustered sleep gaps (shared/role account or travel).

## Coordination signals (vs. organic virality)

Real CIB shows: **batch account-creation** clustering on one day/week; **near-simultaneous** posting of the same link/hashtag (within minutes/seconds); follower<50 paired with high amplification; jumbled `user7492931` handles, no pic/bio; profile photos that reverse-search to stock or other suspended accounts; high-centrality nodes moving in sync. Organic virality has dispersed timing and diverse, personalized accounts — don't mistake a fast trend for a network.

Go deeper: Bellingcat's Online Investigation Toolkit (bellingcat.gitbook.io/toolkit, social-media + Auto Archiver) and WhatsMyName (github.com/WebBreacher/WhatsMyName — read its detection-rule JSON to understand what a "hit" actually means).
