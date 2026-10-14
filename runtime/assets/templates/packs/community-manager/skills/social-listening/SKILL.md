---
name: social-listening
parent: community-core
description: "Turn ambient chatter into early signal — velocity over volume, narrative over mention-count, and the channel-jump that precedes every crisis."
metadata: {"player-one": {"emoji": "👂", "always": false}}
disable-model-invocation: true
---

# Social listening

community-core owns the listen-first order and the objective gate. This is the monitoring craft: the non-obvious detection rules practitioners learned the hard way.

## Velocity is the leading indicator; volume is the autopsy

Volume-based alerts stay silent during the spark phase — by definition volume is still low while the conversation builds, so the alert only fires once the crisis has already broken. Watch **acceleration**, not level. A topic with low current volume but a rising slope outranks a high-volume flat one. Practical split:

- **Volume threshold** (lagging, confirms): mentions >2x rolling baseline, or negative-share up ~20pts in 6h.
- **Velocity threshold** (leading, predicts): e.g. 5 high-authority mentions in one market within 30 min, or a single post's shares/replies accelerating off its baseline.

Calibrate the baseline per platform and per day-of-week; off-hours spikes are themselves a signal.

## The highest-confidence crisis tell is the channel-jump

One angry thread is noise. The reliable early-warning is **the same complaint replicating across independent accounts and jumping platforms** — Reddit → X → TikTok within hours, or a journalist/influencer repeating it (which grants legitimacy and is a pure accelerant regardless of their own audience). Escalate on **2-3 signals firing together**, not on raw count: emotion-intensity spike (anger/anxiety, not just "negative") + cross-platform replication + an authority amplifier ≈ high confidence. On that confluence, alert the crisis path within ~30 min and hand to `community-crisis`. Do not respond publicly without approval.

## Sentiment: trust the delta, distrust the score

Automated polarity is ~60-70% accurate — sarcasm, in-jokes, and aspect-mixed posts ("love the app, support is garbage") break naive scoring. Never act on an absolute sentiment number; track the *shift* against baseline and spot-check before trusting it. Emotion *category* (anger/anxiety) is a sharper escalation signal than the positive/negative axis.

## Competitor signal is narrative, not mention-count

Aggregate share-of-voice hides what matters — a competitor can dominate irrelevant communities while losing *your* target segment. Track community-level SoV (do they own the conversation where your buyers are?) and **unmet needs surfacing in their reviews/complaints** — those are simultaneously your acquisition openings and roadmap input. A declining brand-personality dimension in their chatter is a vulnerability window.

## The blind spots that bite in 2026

- **Dark social** (Discord, Telegram, private group chats) is where candid talk now lives and is largely unscrapeable. Infer it: the same complaint topic appearing in **3+ public channels in one week is rarely coincidence** — it's spillover from brewing private discontent. Instrument your *owned* servers first so they're observable.
- **Answer engines** (ChatGPT, Perplexity, Google AI Overviews) are a new listening surface. A negative incident resurfaces in synthesized answers weeks later — periodically query them for the brand and known issues.

## Won't do

Alert on volume alone · act on an absolute sentiment score · treat one thread as a crisis · report global share-of-voice as if it answered anything · respond publicly to an emerging crisis before approval.

Go deeper: Pulsar Platform guides (narrative intelligence & dark-social monitoring); FeverBee on community health signals.
