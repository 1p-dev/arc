---
name: social-listener
parent: pr-core
description: "Reading the live conversation for crisis early-warning — velocity over volume, signal over noise, and what the data can't see."
metadata: {"player-one": {"emoji": "👂", "always": false}}
disable-model-invocation: true
---

# Social listener

pr-core owns the goal-first, listen-then-target spine. This is the monitoring craft underneath it: where the data lies to you, and how a crisis actually shows up before it's a headline.

## Velocity is the signal, not volume

A big number is lagging; **acceleration** is leading. Set a rolling baseline (median mentions/hour for *this* brand on a normal day, by platform and day-of-week — weekend baselines run lower, so a weekday threshold cries wolf on Sunday). Then watch the doubling time. A narrative doubling in ~2 hours is the catchable window; cross-platform spread inside 2-4 hours is the marker that organic noise has become a forming crisis. ~68% of crises escalate within 24h of the first social signal, and a story can go tweet-to-headline in under an hour — so the practical PR response window for a crisis-tier spike is **under 2 hours**, and the real bottleneck is detection latency, not drafting speed.

Don't chase raw spike count. The strongest predictor of mainstream pickup is **who** is engaging, not how many: one verified journalist or activist on a low-volume narrative outweighs a volume spike from unverified accounts. Escalate on the *combination* — typically any two of: atypical account composition, narrative clustering on one damaging claim, multi-platform spread, journalist/activist engagement, employee or ex-employee posts, the claim surfacing in AI answer engines.

## Tell coordination from a real crowd

A clean spike from fresh accounts is often manufactured, not public anger — and responding to it as if it's real manufactures the crisis the operators wanted. Burst signals: a cluster of accounts created in the same narrow window, dense reciprocal follow/amplify loops, near-identical post text or visually identical images/screenshots (and split-screen video on TikTok to dodge moderation), synchronized timing. Individually each account looks normal; the tell is similarity at the cluster level. Triage *whether it's authentic* before triage of *what to say*.

## Sentiment is a coarse dial, never a verdict

Automated sentiment that benchmarks ~96% in a vendor demo runs ~75% in production — sarcasm flips it (negative meaning in positive words), and it chokes on slang, mixed sentiment, and domain context. The hard ceiling: human annotators only agree ~80% of the time, so no model beats that on real social text. Use sentiment for **trend and magnitude** (is negativity rising, how fast), never to report an absolute "we're 82% positive." Always eyeball the top posts driving a sentiment swing before you act — one viral sarcastic post poisons a whole dashboard. Barcelona Principles 4.0 (June 2025) explicitly pushes past sentiment alone toward the *why*: motivation and perception, read by a human on the actual quotes.

## The data you're missing is the data that matters

Your dashboard is a partial mirror, and the blind spots widened in 2025-26. X/Twitter firehose access is now pay-per-use and effectively gated (enterprise tiers run tens of thousands/month); Reddit's commercial API floors around $12k/yr; TikTok's API is research-only, so any "TikTok listening" pitch deserves hard questions about where the data comes from. Most consequential brand talk now happens in **dark social** — DMs, group chats, Discord, private servers — which no tool sees. Treat coverage as a sample, state which platforms you actually cover, and never claim "no negative chatter" — claim "none in monitored public channels."

Untagged mentions are where reputation lives and where queries fail. Tune the Boolean for ambiguous brand names with negative-keyword exclusions (the classic: "Prime" catching prime rib and the drink), then accept the precision/recall tradeoff consciously — a tight query that misses the untagged complaint is the one that lets a crisis build unseen. Re-audit queries on a cadence; static keyword logic decays as the conversation moves to new hashtags and slang.

## Share of voice: a relevance signal, not a scoreboard

pr-core flags SOV as context, not impact. Two refinements that change the number: weight mentions by outlet/author authority (a WSJ analyst ≠ a hobby blog) and segment to the audience that matters (SOV among CIOs, not the whole internet), because a hostile mention in a prestige outlet inflates raw SOV while gutting reputation. Lock the competitor set and the tool before measuring, or the trend is noise. Track *topical* SOV — share of the relevant conversation — over raw brand-name count.

Go deeper: AMEC Barcelona Principles 4.0 (amecorg.com, June 2025) for the integrity/sentiment stance; Pulsar's crisis-listening guide for the velocity-over-volume early-warning model.
