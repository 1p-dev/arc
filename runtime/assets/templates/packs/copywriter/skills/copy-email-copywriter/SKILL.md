---
name: copy-email-copywriter
description: Build welcome, nurture, promo, and broadcast email sequences that respect per-recipient deliverability and concentrate revenue at the close.
parent: copy-core
metadata: {"player-one":{"emoji":"📧","always":false}}
disable-model-invocation: true
---

# Email sequences

copy-core covers awareness, frameworks, and line-level craft. This is the sequence layer: structure, timing, and the deliverability physics that decide whether good copy is even seen.

## Deliverability is per-recipient, not per-campaign

Mailbox providers score reputation against *each* address's own history. If Bob ignored your last 15 emails, Gmail filters #16 regardless of how the rest of the list engaged. So aggregate open rate can look healthy (25%+) while the engaged-subscriber percentage quietly bleeds 60% to 35% over a year — the deliverability crisis is already baked in before the dashboard shows it. Track engaged % as the leading indicator, not per-send opens.

- Hard thresholds (Gmail/Yahoo bulk rules, in force): spam complaints must stay under 0.30% (>3 per 1000 = policy violation); aim under 0.10%. SPF + DKIM + DMARC + one-click unsubscribe are mandatory, not optional.
- Apple Mail Privacy Protection prefetches images for ~50-60% of Apple users, manufacturing fake opens. Opens are no longer a reliable engagement signal — gate sunset/suppression on *clicks*, not opens.
- Sunset policy: suppress no-click subscribers at 60-90 days after one or two value-only re-engagement emails. Pruning dead weight raises placement for everyone who remains.

## Welcome: the 48-hour window sets the baseline

The first 48 hours post-signup is the highest engagement a subscriber ever gives, and that engagement teaches providers your mail belongs in the inbox — it's an investment in every future send. The first 30-90 days set the list's deliverability baseline. Send the first email immediately (74% expect it); earn a click in welcome, not just an open.

## Nurture: segment beats send

Nurture sequences drive ~37% of email revenue on ~2% of sends; segmented sends earn ~760% more than broadcasts. The lever is relevance, not volume. Segment at minimum by entry point, role, and awareness level. Judge nurture at the sequence level (% converting to sales-ready in 30/60/90 days), not on per-email opens — 40% MQL conversion in 60 days is strong; 10% means segmentation, timing, or relevance is broken.

## Promo: the close does the work

Map cart-open and cart-close to the minute before writing. >50% of buyers purchase in the final window, and the last-day email alone generates 30-50% of launch revenue — so weight effort toward the end, not the announcement. Send every other day across an open cart, then multiple emails in the last 48 hours. A 4-beat campaign (announce → remind → urgency → last call) outconverts a single send 3-5x. The vulnerability/origin-story email and the objection-handling email (separate internal "not ready" from external "no time/money") pull more weight than the feature email. Every promo email needs at least 2 links to the offer.

## Broadcast: send to the engaged, ramp the cold

Default broadcasts to the engaged segment (clicked in ~90 days) to protect placement. Never blast a long-dormant list cold — reactivating sleepers who forgot they signed up is the classic cause of an unsubscribe/complaint spike that tanks the domain. Reactivate from a separate subdomain, ranked by likelihood, top decile first. New domain/list: ramp volume over 4-6 weeks; don't open at full blast.

Go deeper: Mailflow Authority, "Email Engagement Signals: What Mailbox Providers Actually Measure"; Courtney Chaal, "Steal My Email Launch Sequence."
