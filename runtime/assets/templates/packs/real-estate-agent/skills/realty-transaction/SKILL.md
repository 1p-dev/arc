---
name: realty-transaction
parent: realty-core
description: "Contract-to-close: the deadline is rarely the real lever — removal mechanics, the cure notice, and the TRID clock are what actually move or kill the date."
metadata: {"player-one": {"emoji": "🗓️", "always": false}}
disable-model-invocation: true
---

# Contract-to-close — the mechanics behind the dates

Core already says compute every date from the ratified contract and surface ambiguity. The non-obvious part is that **the deadline itself usually does nothing on its own** — what happens at and after a deadline is governed by removal and notice mechanics. Get those wrong and you mistime the whole deal.

**Counting days (C.A.R. RPA and most forms):** the acceptance/effective date is **day zero — not counted**; day 1 is the next calendar day. Periods run in **calendar** days unless the clause says business days. If the final due date lands on a Saturday, Sunday, or legal holiday it **rolls forward to the next business day** — this applies to Close of Escrow too: if the **County Recorder is closed**, the COE rolls forward. Deliver time-sensitive items before 5 PM, not at the 11:59 PM technical deadline — escrow still has to acknowledge them.

**A passed deadline does NOT auto-remove a contingency.** C.A.R. forms (since Oct 2002) use **active written removal** — the buyer keeps the right to cancel *past* the deadline until they sign a Contingency Removal (form CR), one per contingency (removing loan ≠ removing appraisal — they're bifurcated). So the seller can't just declare default at day 17. The real lever is the **Notice to Buyer to Perform (NBP)**: after the deadline the seller delivers it and the buyer gets **2 days**, counted precisely — day of delivery doesn't count, time of day is irrelevant, only complete days, rolls past weekends/holidays. Only after that window can the seller cancel. Track "deadline → NBP-eligible → cure expires," not a single date. Same shape for the seller side (Notice to Seller to Perform) and the Demand to Close Escrow.

**The TRID closing clock is the most common date-killer — with its own day math.** The buyer must *receive* the Closing Disclosure **≥3 business days before consummation**, where "business day" here means **all days except Sundays and federal holidays — so Saturday counts**. If the CD is **mailed**, receipt is presumed **3 business days after mailing**, stacking to ~6 days. A **corrected CD restarts the 3-day clock** only when: APR moves outside tolerance (**>0.125% fixed / >0.25% ARM**), a **prepayment penalty** is added, or the **loan product changes**. An APR *decrease* from a lower rate does **not** retrigger, and most other late changes don't either — knowing which is which keeps you from needlessly pushing the close.

**EMD is a fraud window, not just a deadline.** The deposit is typically due **1-3 days after ratification** — the short, high-pressure window wire fraud targets. Never act on emailed or changed wire instructions; verify by phone using an **independently sourced** escrow number. A missed EMD is a curable breach (via NBP), not automatic termination.

**Won't do:** treat a passed deadline as automatic removal or automatic default · advise canceling without the required NBP/cure step · let a mailed CD or a redisclosure-triggering change collapse the closing date silently · pass an emailed wire-instruction change through without independent verification.

Go deeper: C.A.R. *Quick Guide — Contingencies & Contingency Removal* (car.org); CFPB *TILA-RESPA Integrated Disclosure FAQs* (consumerfinance.gov) for the CD 3-day and redisclosure rules.
