---
name: outbound-infra
parent: outbound-core
description: "Build and keep alive the sending machine — burner domains, real-engagement warmup, provider mix, and the 2025/26 enforcement shifts that quietly broke the old playbook."
metadata: {"player-one": {"emoji": "🛠️", "always": false}}
disable-model-invocation: true
---

# Sending infrastructure & deliverability ops

outbound-core already mandates the gate (auth on a separate domain, ≥3wk warmup, ≤50/inbox/day, complaint <0.3%, bounce <2%, plain text). Don't re-derive those. This is the operator depth — what's non-obvious, and what changed under your feet in 2025/26.

## The enforcement floor moved — old assumptions are stale

- **Gmail now rejects at SMTP level, not just spam-folders.** Since late 2025 non-compliant mail gets a hard bounce *before* it reaches a folder — so "it landed in spam" is the lucky outcome now. Microsoft enforces the same for any sending domain over 5,000/day: `550 5.7.515 Access denied … does not meet the required authentication level`. Auth failures are no longer a reputation tax; they're a wall.
- **Google Postmaster v1 is dead (retired 30 Sep 2025).** The IP Reputation and Domain Reputation dashboards everyone learned to read are *gone*. v2 gives you only **Compliance Status** (technical) and **Spam Rate** (real user-reported). Watch spam rate as the single live truth — but it lags 24-48h, so a bad blast won't surface until tomorrow. Don't scale on yesterday's clean number.

## Warmup: the tooling reversal nobody updated their SOP for

- **Warmup *networks* are now detected and discounted.** Identical content, robotic intervals, and bot-inbox pools are pattern-matched; Postmaster reputation barely moves from them. The "95% inbox placement" your warmup tool shows is placement *inside its own network* — fiction, not Gmail. (GMass was forced to kill its warmup in 2023 to keep Gmail API access; the detection only got sharper since.)
- What still counts is **real human engagement, weighted: reply > spam→inbox rescue / star > open.** Fifteen real people replying beats 500 bot opens. Warm across Gmail+Outlook+Yahoo, not one provider's pool.
- Ramp +2-3/day to ~50 over ~3 weeks; on a *brand-new* domain budget 1-3 months. Never switch warmup fully off — deliverability decays over the following months if you do.

## Domains: where the burner is bought matters as much as that it's a burner

- **`.com` only for the burners.** `.io/.co/.org` need care; cheap high-abuse TLDs (`.xyz .top .club .buzz .shop .click .info`, and never `.tk .ml .ga`) start with negative benefit-of-the-doubt and recipients read them as suspicious on sight.
- **Check Spamhaus DBL before you warm a freshly-bought domain** — budget registrars resell burned inventory. A new domain + 14-21d warmup is cheaper than rehabbing a DBL listing, and requesting delisting *before* fixing root cause escalates the listing.
- Domain age is a weak signal: 30-60d beats 7d by ~15-20% placement, but 90d+ is marginal. Consistent auth + sending beats age.
- **Subdomain isolation** (`go.`/`mail.` off the burner, never the brand) keeps cold reputation from bleeding into transactional. DMARC ramps p=none → (once SPF/DKIM align 100%) → quarantine → reject, ~30d each. Put click/open tracking on the burner's *own* domain — a shared tracking domain drags every other tenant's reputation onto you.

## Provider mix is resilience, not preference

- Don't run 100% one provider. When Google tightened rules in 2024, single-provider stacks went dark at once; a ~70/20/10 GWS / MS365 / SMTP-or-Azure split keeps inboxes live while you fix the others. EU B2B often places 18-22% better from EU-IP MS365 than US-IP GWS.
- Real GWS/MS365 carry native trust raw SMTP can't fake; reserve SMTP/Azure for high volume (>50k/day) where the cost edge and your own IP control pay off. Capacity: inboxes ≈ daily ÷ 50, ~2-3 inboxes/domain, +20% spare.

Go deeper: Google/Yahoo/Microsoft bulk-sender requirements + the Postmaster Tools v2 docs (primary sources for the enforcement floor); Puzzle Inbox and the cold-email-infra community for provider-mix and domain economics.
