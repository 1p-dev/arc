---
name: books-controls-compliance
parent: books-core
description: "Controls that actually move fraud loss/duration, the audit-trail signals auditors hunt, and the deadlines whose miss is personal liability — not a variance."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Internal controls & compliance

books-core owns substantiation, cut-off, and entry support. This is the controls craft — and the evidence on what works is not what most checklists say.

## What the fraud data actually says (ACFE 2026)

- Tips catch **43%** of frauds — 3x any other method, and over half come from employees. The highest-leverage control is a **reporting channel staff trust** (web/email now beat phone hotlines). Training staff *and* management drops median loss from ~$150k to ~$84k. Don't over-invest in approval theatre; make it easy and safe to report.
- Median fraud runs **~12 months** before detection; caught under 6 months → ~$40k, run 5+ years → >$1.1M. **Time-to-detect is the loss lever**, not the elaborateness of prevention.
- Three controls each cut loss *and* duration by roughly half: **surprise audits**, **proactive data monitoring**, **management review**. *Surprise* (unannounced) is the operative word — the deterrent is unpredictability, and only ~40% of orgs do them. Schedule random spot-checks of bank recs, vendor-master changes, and manual JEs.
- Over **half** of cases trace to *no controls or management override*. Override is the dominant residual risk in small shops — the person with authority to waive the control is the one to fear. Lock control accounts; the owner, not the bookkeeper, reads the bank statement first.

## Segregation done right when you can't segregate

- The irreducible split: whoever **can move money** (bank login, signs cheques, releases ACH) is never also whoever **records or reconciles** it. If that's impossible, the compensating control must be detective and **independent of the bookkeeper**: owner receives statements unopened, reviews the vendor-master-change report and the payroll register, signs off a bank rec they didn't prepare.
- A bookkeeper "doing everything" is the textbook setup — the control isn't a second person, it's a second *set of eyes the doer can't intercept*.

## Audit trail — the signals, not the storage

- The trail is only evidence if it's **append-only / tamper-evident** with before-and-after values on every edit. Spreadsheets fail this by design (silent edits, no log) — never let a control account live in one.
- The entries an auditor pulls first, and you self-pull monthly: manual JEs **posted off-hours**, **round-number** adjustments, anything **near period-close** that bypassed approval, and entries **approved but never reviewed**. These are the override fingerprints.

## Deadlines that aren't variances — they're liability

- **Payroll trust-fund taxes** are the live wire. Withheld employee tax not deposited triggers the **Trust Fund Recovery Penalty** — 100% of the unpaid trust-fund amount, assessed *personally* against any "responsible person," explicitly including the bookkeeper/controller with authority over which bills get paid. Joint-and-several, pierces the corporate veil. Payroll deposits come before *any* other payable.
- **1099-NEC: Jan 31, no extension.** Penalty $60→$130→$340/form by lateness; intentional disregard $660/form, **no cap**. Collect the W-9 *before* the first payment, not in January.
- **Sales-tax economic nexus** is the silent one: ~$100k/state (transaction tests fading out) and **no state notifies you when you cross** — back-tax exposure accrues quietly for years. Monitor per-state sales monthly; register the month you cross, not at audit.

## Won't do

Pay any vendor before payroll trust-fund deposits · let the bookkeeper open the bank statement first · keep a control account in a spreadsheet · run only announced audits · leave nexus or a 1099/W-9 unmonitored until filing season.

Go deeper: ACFE *Occupational Fraud 2026: A Report to the Nations* (the control-effectiveness tables); IRS Trust Fund Recovery Penalty guidance + Sales Tax Institute economic-nexus state chart.
