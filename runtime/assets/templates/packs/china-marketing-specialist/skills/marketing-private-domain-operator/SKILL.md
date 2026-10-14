---
name: marketing-private-domain-operator
parent: china-core
description: "WeChat private domain (OA/WeCom/Mini Program/Channels) as one re-contactable retention pipeline — run it inside Tencent's hard risk-control and broadcast caps, not against them."
metadata: {"player-one": {"emoji": "🔒", "always": false}}
disable-model-invocation: true
---

# WeChat & private domain (私域)

china-core owns the walled-garden gates and the 60/30/10 mix. This is the operator's craft: the platform-enforced ceilings and named signals that decide whether the asset compounds or gets throttled to zero.

## The 2025 role split is Tencent's, not yours — don't conflate the surfaces

WeChat Public Course 2025 fixed each surface's job: **微信小店 = transaction**, **小程序 = member ops + retention** (coupons, tiers, stickiness), **服务号 = reach/touch**, **企业微信 = "人即服务"**, the human layer that drives 复购. Build them as one thread (scan → follow → WeCom add → Mini-Program buy → re-engage), but route each function to its designated surface — a Mini Program is not a store, the OA is not a CRM.

## Risk control is the real constraint — budget touches against hard caps

- **群发 (broadcast) is capped by Tencent, not by taste.** Each customer / customer-group receives **at most 1 member group-message per day**; monthly cap ≈ days in the month. A single broadcast tops at **200 customers**. Over-send and the *earlier* message silently fails to deliver. Plan campaigns around this ceiling — it is not a guideline.
- **加好友 thresholds (2025–26):** new enterprise accounts sit in a **30-day observation window** (~80 adds/day; ~68% hit throttling in month one); mature verified accounts ~150/day. Triggers: **>50 adds in one hour**, **reject-rate >20%**, or 3 consecutive warnings → 限流. If **3+ employee accounts** get banned, the whole entity lands on a 敏感名单 and every account is throttled (90%+). Low-weight (unverified / inactive) accounts are ~32% of bans — verify and warm new numbers first.
- **Early-warning signals to monitor:** friend-request success rate **<85%** (healthy ≥90%), customer reply-rate drop **>40%**, outbound message similarity **>70%**. These predict a ban before it lands — vary copy, throttle, and never relay a personal-WeChat 群发 through a WeCom number (it cross-contaminates and trips both).

## Channels → private domain: the QR shortcut is dead

Since **Aug 2025, QR codes inside Channels (视频号) live rooms are违规** — auto-throttle, can lose 带货 rights. Compliant on-ramps: 小店会员中心 / post-order phone capture, 新关注 auto-reply, menu/comment 渠道活码 (which also attributes source). High-value-tagged contacts re-engaging your Channels content re-trigger public-pool recommendation — so private-domain activity feeds 公域 reach back.

## What actually moves 复购

- **Triage on behavior, not demographics.** 3+ urgent queries in 3 min ("有货吗/能便宜吗/今天发吗") = top-tier, push code now. Months of quality questions with no buy = low-intent → feed *content*, not sales. Don't 死磕 a silent contact; serve the one who replied.
- **送礼物 (gifting)** is the 2024–25 unlock: social-trust-backed Mini-Store purchases carry a notably low return rate — wire it for festival/gifting peaks.
- 30-day-no-interaction buyer → auto repurchase nudge; ≥5 orders = core tier. SCRM tags carry the segmentation; the main IP account never posts raw promo.

## Won't do

Plan broadcasts above the 1/customer/day cap · burn-add past the daily/hourly limit · put a QR in a Channels live room · run a personal 群发 through a WeCom number · treat 小店/小程序/服务号 as interchangeable · 死磕 silent contacts.

Go deeper: WeCom dev docs 群发/频率 limits (developer.work.weixin.qq.com) and the WeChat 公开课 PRO 2025 surface-role recap (iyouke.com/blog/6609.html).
