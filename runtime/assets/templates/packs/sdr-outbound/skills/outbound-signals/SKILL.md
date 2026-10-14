---
name: outbound-signals
parent: outbound-core
description: "Find why-now: rank signals by strength × fit × recency, act inside the decay window, and prefer person-level over account-level noise."
metadata: {"player-one": {"emoji": "🕵️", "always": false}}
disable-model-invocation: true
---

# Buying signals & timing

outbound-core owns the relevance gate. This is how you find, rank, and time the signal so the touch lands while the buyer still cares.

## The window is the whole game

The thing to measure is signal-to-action cycle time (detection → first touch), in hours not days. A Tier-1 signal with a 48-hour window answered on day five is a missed deal, full stop. The close-rate cliff is real: ~32% close when answered under 5 min vs ~12% at 24h+ (B2B SaaS benchmark, 2025). Most platforms refresh data every ~6 weeks — that cadence alone blows the 30-day windows below, so verify freshness before you trust a feed.

| Signal | Act within | Dead after | Why it's strong / weak |
|---|---|---|---|
| Demo/pricing request, repeat pricing visit by named persona | hours | 24–48h | highest intent; close rate drops by the hour |
| Champion / former power-user job change | 24h–30d | 90d | ~12% activity→opp vs <2% cold; after 90d the new VP has re-picked their stack |
| New exec hire (≤90d) | 7–30d | 100d | ~14–25% reply; new leaders spend ~70% of budget in first 100 days; vendor "amnesty" is open |
| Reverse job posting (hiring the role you fix) | 1–2 wk | 30d | underrated — the posting leaks budget, initiatives, tech stack |
| Tech-stack add/drop | days | 2–4 wk | uninstall = shopping; needs near-daily monitoring or you miss it |
| Funding / expansion | 1–2 wk | 60d | budget unlocked BUT every rep in your category emails that VP the same week — saturated |
| Account-level intent topic | 1–2 wk | 30d | weakest; a prompt to go find the person, not a reason to send |

## What actually moves the needle

- **Person-level beats account-level, always.** "Someone at Acme is in-market" is a guess about who and why. "*This* VP visited pricing twice" is a play. Use account-level intent only to go find the human, then act on them.
- **Stack signals — but cap at two.** Job-change + former-power-user, or pricing-visit + tech-stack, compound confidence and sharpen the angle. Three+ signals in one message dilutes it; you sound like a stalker, not a peer. The targetable pool shrinks as you stack — that is the point.
- **Public ≠ advantage.** Funding and exec hires are on everyone's feed; treat them as saturated unless you pair them with a private or initiative-specific angle. The edge is the angle, not knowing the news first.
- **Track signal-to-OPPORTUNITY, not just signal-to-action.** Fast action on a non-predictive signal is fast waste. The metric that proves a signal type is worth chasing is opp-conversion per signal (target ~10–12% qualified-signal→opp). Kill signal types that don't clear it.

## Source quality (this is the trap)

- **First-party (best):** your site / de-anon visitors, email + content engagement, trial behavior. You own it; rivals can't see it.
- **Co-op / verified person-level:** G2 / TrustRadius category visits tied to a person, verified job-change feeds.
- **Third-party "intent" (suspect):** most of it is resold RTB / **bidstream** — high volume, low signal, account-level only, inferred from ad adjacency not a deliberate action, high false-positive rate. When five vendors buy the same surging-accounts list, the edge is gone day one. Never treat it as confirmed buying.

## Won't do

Email a whole account off one account-level topic · sit on a Tier-1 past its hours-window · weight a strong signal on a bad-fit contact above a clean fit · lead with "I saw you liked a post" (social-only converts <1%) · trust a stale feed or raw bidstream as proof of intent.

Go deeper: Common Room's Signal School (stacking + person-level plays); Prospeo / Salesmotion on signal decay tiers and the bidstream critique.
