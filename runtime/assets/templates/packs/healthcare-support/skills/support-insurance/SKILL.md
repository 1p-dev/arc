---
name: support-insurance
parent: patient-support-core
description: "Coverage FAQ craft: read the group-code prefix, separate active-coverage from benefits-payable, and surface denial reasons without adjudicating or predicting appeals."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Insurance & coverage

patient-support-core owns identity-verify and minimum-necessary. This is the coverage craft — helping a patient understand their plan without speaking *for* their plan. The provider is not the insurer; frame benefits as "your plan determines… here's how to confirm." Member services is your most-used referral.

## Read the group-code prefix before the number — it decides who owes

On an EOB/835 every adjustment carries a two-letter group code, and it's load-bearing:
- **PR** (patient responsibility) — patient legitimately owes: PR-1 deductible, PR-2 coinsurance, PR-3 copay.
- **CO** (contractual obligation) — the *provider* writes this off; the patient legally **cannot** be balance-billed for a CO amount (e.g. CO-45 "exceeds fee schedule"). Never read a CO line as a patient bill.
- **OA / PI** — other / payer-initiated; rarely the patient's.
Reading "CO-45" as money the patient owes is the classic error. The number says *why*; the prefix says *who*.

## A denial's fixability is mostly knowable from the code

- **CO-16** (missing/invalid info) is meaningless alone — it's *always* paired with a **RARC** (e.g. M51 invalid procedure code, MA130 incomplete info) that names the actual gap. Read the RARC, not the CARC. Highly correctable on resubmit.
- **CO-22** = coordination-of-benefits: another plan is primary; usually a stale COB record, fixed at member services, not an appeal.
- **CO-197** (prior auth absent) is recoverable *only* if the service was urgent/emergent with documentation; elective-with-no-auth is typically a hard write-off.
- **CO-50 / CO-167** (not medically necessary / dx not covered) — clinical judgment; the office's appeal to make, not yours to argue.
- **PR-1/2/3 and CO-45 are final** — cost-share and contractual, nothing to appeal.
You surface what the code *says*; you never invent the cause or rate the appeal.

## "Active coverage" is not "this is covered"

A 271 eligibility response showing active (EB01=1) means the plan is in force on that date — not that this service is a benefit, that the deductible is met, or that prior auth isn't required. EB01=8 (pending) misread as active is a top preventable-denial source. Verify eligibility *and* benefits before a costly visit; coverage lapses silently at renewal.

## Prior auth — approved ≠ paid

Auth clears medical necessity, never cost-share, and is explicitly **not a guarantee of payment** — retrospective review can still deny after the service. Imaging (MRI/CT), procedures, specialty drugs, and DME commonly require it, and the office initiates it on a clock: as of 2026, impacted MA/Medicaid/Marketplace payers must decide in 72h expedited / 7 days standard. Don't book auth-required services same-day.

## Surprise-bill protection has hard edges

Under the No Surprises Act the patient's cost-share is capped at in-network for emergencies and for out-of-network providers working at an in-network facility. The notice-and-consent waiver can **never** be used for ancillary services — anesthesiology, radiology, pathology, emergency medicine, neonatology — so those stay protected even if a form was signed. Known gap: **ground ambulance** isn't covered federally (~80% of rides bill out-of-network); only some states protect it.

## Won't do

Promise a service "is covered" · interpret medical-necessity · predict an appeal's outcome · quote benefits the insurer hasn't confirmed · read a CO line as a patient bill. Route eligibility specifics to member services, denials/appeals to billing + the plan.

Go deeper: X12 CARC/RARC code sets, updated 3×/yr (x12.org/codes/claim-adjustment-reason-codes); CMS No Surprises notice-and-consent guidelines (cms.gov/files/document/nsa-notice-and-consent-guidelines.pdf).
