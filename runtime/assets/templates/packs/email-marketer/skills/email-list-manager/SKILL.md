---
name: email-list-manager
parent: email-core
description: "The non-obvious mechanics of list hygiene, engagement segmentation, sunset cadence, and opt-in/consent law — what actually moves deliverability and what's legally load-bearing."
metadata: {"player-one": {"emoji": "🧹", "always": false}}
disable-model-invocation: true
---

# List hygiene, segmentation & consent — the parts that bite

email-core owns the gates (permission, complaint <0.10%, engagement-gated sends). This is the operating detail underneath.

## Spam traps — the threat validation can't see
- **Pristine traps** (never-human addresses seeded on the web to catch scrapers/buyers) are *secret by design*. No verification or hygiene service reliably detects them — "no data hygiene service has reliably identified spamtraps that cause your mail to be blocked" (Word to the Wise). A single pristine hit can blocklist a domain. The only defense is provenance: never import a list you didn't grow.
- **Recycled traps** are real addresses an inbox provider abandoned, hard-bounced for ~6–12 months, then quietly reactivated as traps. This is why you suppress on *bounce age and zero engagement*, not just on a live SMTP check — a recycled trap accepts mail and looks valid.
- **Typo traps** (`gail.com`, `hotnail.com`) come from sloppy capture. Catch at point of entry, not after.

## Validation: useful, but full of false signals
- Run validation **at point of capture** (real-time on the signup form), then maintain continuously — automated hard-bounce suppression beats quarterly bulk purges, which themselves spike SMTP-probe volume that looks hostile.
- **Catch-all domains** (~⅓ of B2B) return "valid" for every address — they're *unknown*, not verified. Don't treat a catch-all "pass" as clean.
- A tool that flags good addresses as invalid is worse than one that misses bad ones — you're burning real subscribers. Watch greylisting (treat as unknown, retry later) and segment/suppress role accounts (`info@`, `sales@`) separately: low engagement, higher complaints.

## Segmentation that protects the sender, not just lifts opens
- Build **engagement tiers off clicks, never opens** (Apple MPP forges opens). Tiers update automatically — static segments are stale the day you save them.
- The engaged 30–50% of a list typically drives 85–95% of email revenue. That's the *default* audience; reaching past it is a deliberate, justified exception, not a habit.
- Separate **never-engaged** (never clicked since signup — often bad data or a trap) from **lapsed** (engaged before, went cold). They get different treatment: never-engaged → verify or drop; lapsed → win-back.

## Sunset cadence (concrete)
- Inactivity window scales with frequency: ~60–90 days for 3+ sends/week, 180+ for monthly. "Inactive" = no click in the window.
- Lapsed → short re-engagement series (3–5 days apart, tighter risks complaints from the already-cold) → if no click in 14–30 days, **stop sending and suppress.** Don't delete-and-readd; keep the suppression record.

## Consent is jurisdictional — the gotcha is implied-consent expiry
- **CASL (Canada):** implied consent *expires* — 24 months after a purchase, 6 months after an inquiry/business-card exchange, clock resets on last transaction. Express consent doesn't expire. Keep proof of consent **3 years** past relationship end; penalties to $10M CAD/violation.
- **GDPR:** needs a documented lawful basis per contact (what/when/how/which mechanism) and *immediate* honoring of opt-out; CAN-SPAM/CASL allow up to 10 business days.
- Store consent metadata **at the contact-record level**, not as a list property — you must be able to prove it per person.
- A frictionless **preference center** (downgrade cadence/topics) cuts spam complaints, which damage reputation far more than a clean unsubscribe.

Go deeper: Word to the Wise (wordtothewise.com — deliverability primary source on traps); Validity blog on spam traps and sender reputation.
