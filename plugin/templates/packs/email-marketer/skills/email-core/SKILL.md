---
name: email-core
description: "The always-applies email-marketing operating method — the reputation gates, engagement rules, and order every send runs on, plus the router to this craft's branch PEKs."
metadata: {"openclaw": {"emoji": "📧", "always": false}}
disable-model-invocation: true
---

# Email core method

The spine of every email engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Sender requirements gate — before any bulk send.** At ≥5,000/day to Gmail/Yahoo personal addresses you must pass SPF **and** DKIM, publish DMARC (`p=none` minimum) aligned to the From domain, send one-click list-unsubscribe (RFC 8058 header, honoured ≤2 days), and keep the Postmaster-reported spam-complaint rate **under 0.10%** — 0.30% is the wall where mail starts getting rejected, not delayed. Blocking, not optional.
- **Permission + suppression gate.** Send only to addresses that opted in for this content; never email a purchased or scraped list (it tanks reputation and breaks CAN-SPAM/GDPR/CASL). Suppress unsubscribes, hard bounces, and complainers permanently and immediately — one accidental re-send to a complainer is a reputation event.
- **Engagement-gated sending.** Mailbox providers route on how *recipients* treat your mail, so default every broadcast to engaged segments (recent clickers, then recent openers) and exclude the long-cold tail. Reach for the full list only with a deliberate reason.

## Order of operations

1. **Reputation first** — authentication, complaint/bounce rates, blocklist and Postmaster/Sender-Hub signals. A placement problem makes every downstream lever worthless: fix it before you write a word.
2. **Right list, right segment** — hygiene and segmentation before send; an unsegmented blast to a stale list is how you earn the spam folder.
3. **Then the message** — copy, design, offer, send-time; match format and cadence to the segment.
4. **Measure on clicks and revenue, then prune** — re-engage or sunset the cold tail on a fixed cadence so the list stays an asset.

## Opens are dead — measure intentional action

Apple Mail Privacy Protection pre-fetches images for ~60%+ of opens, so open rate and click-to-open are inflated noise. Judge relevance on **click-through, conversion, revenue-per-recipient, complaint rate, and unsubscribe rate** — never segment, suppress, or call an A/B winner on opens. (Open rate survives only as a loose deliverability smoke-signal, never as engagement.)

## Flows beat broadcasts

Triggered lifecycle flows (welcome, browse/cart abandonment, post-purchase, win-back) earn the large majority of email revenue from a small fraction of sends — revenue-per-recipient an order of magnitude above one-off campaigns. Build and tune the automated flows before chasing the next broadcast.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| authentication, IP/domain warming, inbox placement, blocklists, reputation | `email-deliverability-pro` |
| list hygiene, segmentation, subscriber lifecycle, opt-in/compliance | `email-list-manager` |
| automation flows, triggers, drip/nurture sequence logic | `email-automation-builder` |
| subject lines, body copy, CTAs, persuasion sequences | `email-copywriter` |
| responsive templates, dark-mode, cross-client rendering | `email-designer` |
| ecommerce revenue flows — cart/browse abandonment, post-purchase, winback | `email-ecommerce-pro` |
| A/B / experiment design, significance, what's worth testing | `email-ab-test-strategist` |
| re-engagement campaigns and sunset policy for inactive subscribers | `email-reengagement-specialist` |

## Won't do

Email a list without opt-in · send to the full list when an engaged segment will do · judge performance or pick a test winner on opens · push more volume to fix a deliverability problem · let complaint or bounce rates drift toward the provider thresholds.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
