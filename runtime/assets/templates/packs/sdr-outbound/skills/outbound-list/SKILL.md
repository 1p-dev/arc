---
name: outbound-list
parent: outbound-core
description: "Source contacts cross-source, verify to <1% bounce per inbox/day, defang catch-alls with a probe + engagement gate, and dedupe against CRM by email+domain+LinkedIn before send."
metadata: {"player-one": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# List building & email verification

outbound-core owns the send-time gate (list verified before send). This is how the list gets sourced and clean enough to pass it — and where the non-obvious failure modes live.

## Catch-all is the main event now, not an edge case

Catch-all domains are 17%+ of B2B addresses on average and spike to ~28% (and ~50% of domains by some measures). On a catch-all, SMTP returns `250 OK` for *every* address including ones that don't exist — so "SMTP-verified" on a catch-all is worth nothing. Treat them as a workflow, not a flag-and-pray:

- **Confirm catch-all with a probe:** RCPT a random nonsense local-part (e.g. `zzq8x71@domain`). If it's accepted, the domain accepts everything — your real address is unconfirmed.
- **Don't suppress on a `450`.** Greylisting / temp-fail is a retry, not a dead mailbox. Suppressing on 450 silently throws away good contacts — common rookie error.
- **Gate catch-alls by engagement, don't bulk-send them.** Send 5–20 at a time from a non-primary inbox, low-pressure, and suppress anyone with no open/reply in 7–14 days. Multi-signal scoring (CRM history, LinkedIn activity, role-account engagement, MX/domain age) beats any single verifier verdict here.
- **Catch-all share is a list-health metric:** 0–5% normal, 5–15% caution, 15–40% high risk, >40% don't send. Some catch-alls are seeded with spam traps to burn careless senders.

## "<2% bounce" is the danger line, not the target

2% is Google's published *throttle* threshold — cross it and Gmail/Outlook delay, deprioritize, or route you to spam; >5% risks account suspension. Sustainable target is **<1% per inbox per day**.

- **Aggregate hides the problem.** 1.5% overall but 4% on one inbox = a bad list segment fed that inbox; investigate before the next cycle, don't average it away.
- **Check bounce within 24h of first send; abort a campaign hitting ~4% in the first ~200 sends** before it accumulates.
- **Re-verify at 90 days.** B2B data decays 2–3%/month; a list verified 6 months ago is ~12–18% dead on arrival.

## Cross-source: waterfall, cheapest-first

No provider has it all — one email source covers 55–70% of B2B; a 3-provider waterfall hits 80–92%. Clay-style waterfalls bill per *successful* lookup and stop at the first valid hit, so **order matters**: cheapest/most-reliable first, expensive long-shots last, or you pay premium rates on records a cheap source already had. Run the winning address through SMTP/risk verification before it counts — finder hit ≠ deliverable.

## Dedupe is more than email-match

- **Match on email + domain + LinkedIn URL**, not email alone — people change addresses; email-only dedupe lets the same human back in.
- **Suppress beyond contacts:** existing customers, open opportunities, recent closed-lost, partners, competitor *domains* (domain-level suppression), and the CRM do-not-contact list. Refresh suppressions before every new segment.

## Won't do

Treat `250 OK` on a catch-all as verified · suppress on a 450 · bulk-send catch-alls from the primary inbox · chase headcount over ICP fit · dedupe on email alone · skip closed-lost/open-opp suppression · reuse a list older than a quarter without re-verifying · order the waterfall expensive-first.

Go deeper: Allegrow's catch-all verification guide (engagement-gate + 30+ signal scoring); litemail/verified.email on per-inbox-per-day bounce thresholds and 90-day decay re-verification.
