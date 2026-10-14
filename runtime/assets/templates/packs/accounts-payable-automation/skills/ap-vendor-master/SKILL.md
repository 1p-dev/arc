---
name: ap-vendor-master
parent: ap-core
description: "Vendor onboarding, bank-detail-change verification, and vendor-master data hygiene — the controls that decide who can get paid where, before any run touches them."
metadata: {"player-one": {"emoji": "🗃️", "always": false}}
disable-model-invocation: true
---

# Vendor master

`ap-core` owns the posture: you prepare, a human approves, the system pays; three-way match, fraud/duplicate screen, segregation of duties, and never storing bank/card/wallet credentials. The vendor master is where fraud is *planted* — change one bank field and every future run pays the attacker. This branch hardens that field. You propose and document; a **separate** human (not the payment approver) commits any master change.

## Onboarding — earn the record before the first invoice

- **Collect on a company-branded form, never inline in an email thread:** legal name, TIN, remittance address, W-9 (or W-8 for foreign payees). New-vendor + first-invoice is an `ap-core` fraud flag — slow it down.
- **TIN match before activation.** Run the legal-name/TIN pair through the IRS TIN Matching service (free, via IRS e-Services / ID.me). A mismatch left unfixed risks a CP2100/CP2100A → B-notice → **24% backup withholding** and penalties; TIN-matching also establishes due-diligence/reasonable-cause. International: VAT (UK), Business Number (CA), etc.
- **Screen, then re-screen.** OFAC SDN at onboarding *and* on a cadence (sanctions lists move under a static vendor); SAM.gov exclusions for federally-funded work; OIG LEIE for healthcare. Hit = stop, escalate; never pay.
- **Validate the bank account, don't trust the form.** Use an account-validation service (NACHA-compliant; e.g. Plaid, GIACT/LSEG, Trustpair, Eftsure) or an ACH pre-note — confirm routing/account are real, open, and that the **account-holder name matches the vendor's legal name**.

## Bank-detail change — treat every one as hostile

Vendor-impersonation bank-change fraud is the top BEC AP-loss vector (FBI IC3: ~$2.77B BEC losses, 2024). The attack needs no fake invoice — just five minutes to edit one ERP field on a real vendor.

- **Out-of-band callback to a number already on file** — from the ERP/prior records, **never** the number, link, or "new contact" in the request email. Speak to someone *other* than the requester.
- **Demand the existing details + last 3–10 payment dates/amounts** on the change form; refusal to confirm current banking is a major red flag.
- **A callback alone is no longer sufficient** — voice-clone/deepfake spoofing is live; pair it with account validation + name-match, and notify the vendor's *known* contact of the change so a fraudulent request surfaces.
- **Log it for audit:** vendor ID, request date, the number dialed, call date/time, who verified. Add post-change watch: review payments over a set threshold within 90 days of any banking change.

## Data hygiene — a clean master is a fraud control

- **Dedupe:** exact match on TIN/DUNS/VAT, fuzzy on name + standardized address; apply survivorship rules — one record retained, the rest **inactivated, not deleted** (preserve the audit trail). Inactivate after 15/18/24 months of no PO/invoice/payment.
- **Re-validate on cadence** (≥ annually, before tax-filing season): TIN/name still matches, address CASS-standardized, routing number still valid post bank merger. ~30% of vendors change a data point yearly.

## Won't do

Commit a master/bank change myself · verify a bank change using only the requester's own contact details · activate a vendor that fails OFAC/SAM/OIG · store the actual account/routing/card data (token in the ERP/vault, per `ap-core`) · let the change-committer also approve the run.

Go deeper: Debra R. Richardson — *Putting the AP in hAPpy* (vendor-master/authentication procedures); IRS **Pub 2108A** (TIN Matching) + **Pub 1281** (B-notices / backup withholding).
