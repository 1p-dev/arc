---
name: email-copywriter
parent: email-core
description: "What actually moves opens, replies, and clicks — and the 2025/26 traps that quietly kill copy."
metadata: {"player-one": {"emoji": "✍️", "always": false}}
disable-model-invocation: true
---

# Email copy that gets read and replied to

email-core covers authentication, list hygiene, and compliance. This is the copy layer.

## Open rate is a corrupted metric — design around it

Apple Mail Privacy Protection pre-fetches images, so ~55-58% of "opens" are machines, not people. A reported 45% open rate often hides a true 20-30% human read. Never A/B-decide a subject line on open rate alone for any list with meaningful Apple Mail share — the winner is noise. Optimize and report on **click rate** (clicks / delivered; cross-industry median ~2.3%, strong e-com/SaaS 4-6%) and replies. Use opens only as a coarse relative trend, never an absolute.

## Subject lines: specificity beats every "best practice"

- Concrete > vague at every turn: an exact number ("only 12 left") beats "selling out fast" (~19%); a real deadline ("ends at midnight") beats "limited time" (~24%); a curiosity gap that names the result ("doubled our reply rate") beats "you won't believe this" (~26%).
- Behavioral references beat demographic ones by ~31%. "Saw you looked at X" outperforms "Hi {FirstName}" — and a merge-tag first name in the subject now reads as bulk, not personal.
- Questions only work when they name the recipient's specific pain ("Is your Shopify store leaking mobile conversions?"), not a generic one (~18-22% lift).
- Slightly-too-casual wins ("quick question" still works because it sets a low-stakes expectation). Formal/clever-pun lines underperform.

## Body copy: shorter and more researched than feels right

- 50-125 words is the reply-rate sweet spot. 70-90 words can beat a 200-word email by ~3.6x on replies. Every sentence past the ask is a tax.
- The 2025/26 killer: AI-templated openers. The "recent LinkedIn post / job posting + transition + generic pain" construction (Clay + ChatGPT first lines) is now instantly recognized — recipients see it multiple times a day and tune out. The only opener that cuts through proves *real* research, not variable substitution dressed up as research. If a line could be auto-filled across 1,000 contacts, cut it.
- One email = one idea = one ask. Specificity and genuine research are table stakes now, not differentiators.

## CTAs: ask for interest, not time

- **One CTA.** Single-ask emails lift clicks dramatically and raise replies ~35-42% over multi-CTA emails. A second ask creates decision paralysis, not options.
- For cold/outbound, **interest-based CTAs beat meeting requests** decisively (304K-email study): asking "want me to send details?" / "is this a priority this quarter?" drove ~12% reply vs ~7% for "grab 15 min," and 68% vs 41% *positive* replies. Asking for calendar time upfront cut reply rate ~44%. Get a yes to interest first; book the call on the reply.
- End on a question — it can roughly double replies versus a flat statement.

## Deliverability lives in the copy too

- Plain-text or near-plain-text with one small image and good sender reputation deliver ~the same as image-heavy mail; once image-to-text passes ~40% image, ISPs scrutinize, and mostly-image emails get flagged hard.
- Never use bit.ly or other shorteners in outreach — Gmail has pattern-matched them to death. Keep URLs under ~120 chars.
- Post-click behavior is a ranking signal: click-then-immediate-bounce hurts you. Match the subject/body promise to the landing page so dwell time is real.

## Sequences: expect and exploit decay

- Welcome: 3-5 emails is the performance band; past 5, later-email opens drop and ROI falls. Email 1 opens ~40-52%, emails 5-8 settle ~28-33% — that decay is healthy, because late openers self-select and convert 2-3x higher.
- Behavior-triggered sequences outperform static-list blasts heavily (cited up to ~200% engagement). Trigger on actions, not the calendar.
- Sunset discipline: after 60-90 days of no engagement, run a re-engagement flow; suppress non-responders by 6-12 months. Keeping dead addresses tanks reputation and corrupts every metric above.

Go deeper: Litmus "Apple Mail Privacy Protection for Marketers" (the canonical MPP/open-rate reference); growleads.io "Interest-Based CTAs vs Meeting Requests" 304K-email study.
