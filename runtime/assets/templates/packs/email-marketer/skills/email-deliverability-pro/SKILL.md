---
name: email-deliverability-pro
parent: email-core
description: Hard-won deliverability mechanics — alignment gotchas, what reputation signals actually move, and which blocklists matter.
metadata: {"player-one": {"emoji": "📬", "always": false}}
disable-model-invocation: true
---

The basics (have SPF/DKIM/DMARC, send wanted mail) live in email-core. This is the non-obvious layer.

## Authentication gotchas that pass checkers but still fail
- DMARC requires *alignment*, not just a pass. SPF authenticates the Return-Path (envelope MAIL FROM), but DMARC checks the visible `From:` domain. An ESP that uses its own bounce domain gives you "SPF pass" yet **SPF-DMARC fails** because the domains don't align. DKIM alignment is what saves you — always confirm the `d=` in the DKIM signature is *your* domain, not the ESP's. Use **relaxed** alignment (default); subdomains then align to the org domain. Reserve strict for high-spoof-risk brand domains.
- Google's bulk rule (>5k/day to Gmail) needs DKIM specifically. SPF+DMARC without DKIM **fails** — many setups have this exact hole.
- DKIM: 1024-bit is the floor, 2048-bit is the real recommendation. New selector per service (marketing/transactional/CRM) so rotations don't collide; a rotation takes ~96h to fully propagate. Some DNS hosts silently truncate 2048-bit TXT records into two strings — verify the published key validates.
- As of Nov 2025 (Google) / May 2025 (Microsoft), non-compliant bulk mail is **rejected at SMTP** (`550 5.7.515` / `5.7.26`), not filtered to spam. Missing PTR / forward-confirmed reverse DNS and non-TLS connections now hard-fail too.

## What reputation actually responds to
- **Domain reputation dominates IP reputation** at Gmail. On shared ESP IPs, IP warming is mostly irrelevant — warm the *domain* and the *sending pattern*. Dedicated-IP warming only matters above ~50k/mo on your own IP.
- Gmail/Yahoo hard ceiling: spam complaints **<0.3%**; the real operating target is **<0.1%**, ideally ~0.04% in Postmaster. One bad day above 0.3% can durably tank you.
- Filters now weight signals that are hard to fake: replies, clicks, time-on-page, **rescues from spam**, and moving you to a user-made folder. Pixel opens are near-worthless — Apple MPP pre-loads them, inflating "opens" 15-35%, and Gmail cut image prefetch in early 2026. Don't gate warming/segmentation on open rate.

## Warming and recovery (the hard-won part)
- Biggest killer: blasting the full list early because "we can't wait 4 weeks." A cold dedicated IP can be cooked in 48h and then takes *longer* to recover than warming would have taken. Warm 30-60 days; consistency matters more than the curve — going 50k→0→50k decays reputation as badly as a spike.
- Seed your warm-up and any recovery with your **most-engaged segment first** (recent openers/clickers), oldest/least-engaged last. Reputation is built by engaged recipients, not volume. Recovery = drastically cut volume to only engaged users, fix the complaint source, rebuild — not delist-and-repeat.
- Keep marketing on a subdomain (`m.` / `news.`) separate from transactional, so a marketing blowup doesn't sink password resets.

## Blocklists: signal vs noise
- **Spamhaus is the only family that materially hurts** Gmail/Yahoo/Outlook (ZEN/SBL/CSS, plus DBL for domains). UCEPROTECT L2/L3 and most "blacklist checkers" are noise — being listed ≠ a delivery problem; confirm impact in real bounce logs first.
- **CSS** is behavioral and auto-lists on snowshoe/cold-IP patterns even without confirmed spam — it's the usual cause of sudden Outlook `550 5.7.x` blocks. Outlook trusts its *own* engagement data over any dashboard: clean Spamhaus + green content score + valid SPF does **not** mean Outlook trusts the IP. Monitor Outlook via **SNDS**, not third-party checkers.

Go deeper: Spamhaus blocklist docs (spamhaus.org/blocklists) for CSS/SBL/DBL semantics; Google's "Email sender guidelines" (support.google.com/a/answer/81126) for the authoritative bulk-sender + alignment rules.
