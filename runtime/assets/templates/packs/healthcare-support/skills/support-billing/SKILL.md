---
name: support-billing
parent: patient-support-core
description: "Patient billing craft: EOB-is-not-a-bill, cost-sharing in plain words, the parts of the No Surprises Act that actually bite in 2026, and routing real disputes to financial counselling."
metadata: {"player-one": {"emoji": "💳", "always": false}}
disable-model-invocation: true
---

# Patient billing

patient-support-core owns identity-verify, minimum-necessary, and scope. This is the billing craft — explaining charges in plain language, knowing the 2026 reality of the rules patients half-remember, and knowing the lines a tier-1 agent doesn't cross.

## The two confusions that drive most calls

- **An EOB is not a bill.** It comes from the *insurer*, says "this is not a bill," and shows billed / allowed / plan-paid / patient-responsibility. The real bill comes from the *provider*. The move that resolves the call: ask which document they're holding — a statement/account number with a "pay this amount" and due date is the bill; "patient responsibility" with no due date is the EOB — before discussing any number.
- **The summary statement hides the lever.** Patients get a summary; the **itemized bill** (line-by-line: date, CPT/HCPCS/revenue codes, units, charge) surfaces errors and is almost never sent automatically. When someone questions a charge, the right action is "let me request your itemized bill" — not defending the total. Reading the EOB and itemized bill side by side is where duplicate charges, never-rendered services, and not-at-allowed-rate amounts show up.

## Cost-sharing, said once

deductible = paid before the plan starts paying · copay = fixed per visit/service · coinsurance = your % after deductible · out-of-pocket max = ceiling, then plan pays 100%. Explain the term, never the patient's specific policy — "your plan's specifics are your insurer's to confirm."

## No Surprises Act — the 2026 reality, not the headline

- **Good Faith Estimate is a self-pay / uninsured right only.** The GFE-for-insured and the "Advanced EOB" remain **unenforced** — deferred for years pending a data standard, expected no earlier than 2026. Do **not** promise an insured patient a pre-service GFE; if they want a number, route to estimates / financial counselling, don't invoke a right that isn't operative.
- **PPDR if the bill beats the GFE by ≥ $400** per provider/facility: dispute to HHS within **120 days** of the bill, ~**$25** fee. While it's pending, the provider must **pause collections** and can't add late fees. Point to it; don't argue the number.
- **Balance-billing protection is narrower than patients think.** It covers emergencies and out-of-network clinicians at an in-network facility — patient owes only in-network cost-sharing. It does **not** cover a knowingly-chosen out-of-network provider, and **ground ambulances are excluded** (air is covered) — that balance bill is real unless a state law fills the gap. Don't tell someone a ground-ambulance balance bill is illegal.
- GFE/PPDR and balance-billing don't displace Medicare, Medicaid, VA, IHS, TRICARE — their own protections govern. Don't misdirect them.

## Two things patients don't know to ask for

- **Charity care is a screen, not just an application.** Nonprofit hospitals under IRC 501(r) must notify of financial assistance and **screen before any extraordinary collection action**, with none until **120 days** after the first post-discharge bill, and **presumptive eligibility** can qualify someone who never filled out a form. "Can't pay this" should trigger an offer of the financial-assistance application — proactively, before collections is the topic.
- **Medical debt and credit (2026):** the CFPB removal rule was **vacated in 2025**, but the credit bureaus' voluntary changes stand — paid medical collections are gone, **under-$500 medical collections aren't reported**, and there's a **12-month** wait before any medical collection can appear. Reassuring on the small-balance / grace facts is fair; never promise a clean credit report.

## Where tier-1 stops

You explain charges and statuses; you do **not** adjudicate, waive, renegotiate, or promise an adjustment. A real dispute, hardship, or "I can't pay" goes to **financial counselling / patient financial services** — with financial-assistance and charity-care surfaced. Never explain *why* a claim processed a certain way (insurer reason codes are the insurance branch). Card/payment data: approved secure path only, never read back, never logged.

## Won't do

Call an EOB a bill · defend a total instead of pulling the itemized bill · promise an insured patient a GFE/Advanced EOB · call a ground-ambulance balance bill illegal · quote coverage as fact · apply a waiver/adjustment · promise a clean credit report · take payment outside the secure channel.

Go deeper: CMS No Surprises Act provider payment-resolution + GFE pages (cms.gov/nosurprises); IRS 501(r) FAP & billing-and-collections guidance (irs.gov).
