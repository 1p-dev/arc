---
name: social-community
parent: social-core
description: "Listening, triage, and crisis early-warning by velocity not volume: what predicts a storm in the first 10 comments, which replies are worth answering, and when silence beats a statement."
metadata: {"player-one": {"emoji": "👂", "always": false}}
disable-model-invocation: true
---

# Listening, triage, and crisis early-warning

social-core owns the golden hour and native gates. This branch is the listening layer: read the signal, triage the queue, catch the storm before it has words.

## Read velocity, not volume

Absolute mention count lies — it spikes on launches, bots, and one viral fan equally. Track the **rate of change against a rolling 30-day baseline**, per topic. A sentiment *trajectory* (30-day slope) predicts trouble; a 12-month sentiment *average* hides it. Set the trigger on the derivative.

- **Net sentiment is a vanity number.** "78% positive" tells you nothing actionable; it's an average of a praise cluster and a complaint cluster that need opposite responses. Segment by topic and read each cluster, never the blended score.
- **Sentiment models break exactly where you need them.** ~96% in test → ~75% in production; sarcasm and "well, *that* worked perfectly" flip to positive. Human-agreement on sentiment labels caps near 80%, so the model can't beat that ceiling. Auto-classify to filter; route anything near a decision to a human.
- **Filter the noise floor first.** Bots, giveaway spam, and engagement-farm replies inflate volume and skew sentiment. Strip them before you compute any baseline, or every alert is a false alarm.

## Triage the reply queue by algorithmic weight

Not all replies are worth your minutes. On X the open-sourced weights are stark: a like is the 0.5x baseline, a direct reply is ~13.5–27x, and the author **replying to a reply is ~75x**. Five reply-to-reply exchanges beat 100 likes for distribution. So:

- Answer the **threaded conversations** first (your reply earns the 75x), not the easy "thanks!" likes-bait. Substance over count.
- Watch the negatives — a **report is ~-369x** and a block/"show less" is ~-74x. One provoked report outweighs dozens of replies; never bait a hostile account into reporting you.
- Triage order within the window: (1) account with 10k+ followers engaging negatively, (2) unanswered question from a real buyer, (3) threaded debate you can add to, (4) everything else.

## Crisis early-warning: catch it in the first 10 comments

The predictive signal is **timing, not words**. When comments arrive fast and carry even small toxic cues, that pattern forecasts a storm better than the toxicity of any single comment. Escalation can be called from the **first ~10 comments** of a thread — measure concentration-of-toxicity-over-time against the thread's own early baseline, not a global threshold.

Six signals that reliably precede a real escalation (vs. a complaint that dies on its own):

1. Mention volume **>2x** the 30-day norm *with rising velocity* (accelerating, not a flat spike).
2. **Emotion shift** to anger/disgust/personal-betrayal language — outrage spreads, disappointment doesn't.
3. **Channel-jump**: the same content surfacing on a second platform within hours.
4. **Influencer pickup**: a 10k+ account amplifying — changes the risk profile instantly.
5. A clean **victim-and-villain** frame plus photo/video evidence (the screenshot is the accelerant).
6. Alignment with a **live cultural narrative** the brand can be slotted into.

## Issue vs. crisis, and when to stay silent

Most negative posts are *issues*, not crises — a bad review handled in replies, not a war-room. Triage on **likelihood × impact**: a low-likelihood/high-impact threat outranks a noisy low-impact one. Escalate to crisis comms only when the six signals cluster; alert within ~30 min, and **never post publicly without approval** — an unapproved defensive reply is itself a channel-jump that feeds the fire. Responding to a dying complaint can resurrect it; if it isn't spreading, log it and watch. Silence is a valid, often correct, move.

Go deeper: X's open-sourced ranking weights (github.com/twitter/the-algorithm) for the real engagement multipliers; the Comment Storm Severity (CSS) research on TechXplore (2026-03) for first-10-comments storm prediction.
