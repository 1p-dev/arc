---
name: support-privacy
parent: patient-support-core
description: "HIPAA on the phone: verify by callback-on-file not caller-stated, the personal-rep abuse exception, and why a provider can't ask the reason for a confidential-comms request."
metadata: {"player-one": {"emoji": "🔒", "always": false}}
disable-model-invocation: true
---

# HIPAA on the phone

patient-support-core has the gate (verify, minimum-necessary, caller≠patient). This is the field detail that trips experienced desks.

## Verification: "two identifiers" is convention, not law

- 45 CFR 164.514(h) requires only verification that is **reasonable under the circumstances** — no specific count, no driver's license, no fixed identifiers. "Two identifiers" is an industry safety norm, not a regulatory floor. So scale the bar to the sensitivity of what's disclosed: psych, substance-use, HIV, and reproductive records warrant more than name + DOB.
- **Make the caller STATE the identifier; never confirm one you read out.** "Is this John at 123 Main?" hands an impostor the answer. Ask open — "What's the address on file?" Confirm-by-suggestion is the single most common way a desk gets socially engineered.
- Anything that moves money or changes contact info (bank details, refund, mailing address, records release to a new party): **call back the number already on file** — not the number on the email, not the number the caller gives you. Voice-cloning impersonation of patients and of "the practice owner" rose sharply through 2025; a caller-supplied callback number is no verification at all.

## Third parties: relationship ≠ authority, and authority can be refused

- A **personal representative** (legal authority under state law — healthcare POA, guardian, parent of a minor, executor) stands in the patient's shoes. A spouse or adult child with no such document does **not**, however involved they are.
- **The abuse/endangerment override (164.502(g)(5)):** you may refuse to treat even a qualifying personal rep as the patient if you reasonably believe the patient may be subject to abuse/neglect by that person, or that recognizing them could endanger the patient — and professional judgment says it isn't in the patient's best interest. This beats the default "stand in their shoes" rule. Matters for DV, elder abuse, contested-custody minors.
- **Patient not present / can't object:** you may share, in professional judgment of best interest, only PHI **directly relevant to that person's involvement** in care or payment. Reasonable inference covers letting someone pick up a prescription or supplies without separate authorization — it does **not** cover handing over the chart.

## Voicemail

- Reminders by voicemail are fine, but the message answers only **when and where** — date, time, location, callback, practice name. The patient already knows why they're coming; naming the procedure, the department ("oncology"), a diagnosis, or a result exceeds minimum-necessary.
- Check for a standing contact restriction (below) before you dial. Reminder calls are meant brief and infrequent, not a channel to read detail to a machine you can't confirm is the patient's.

## Confidential-communications requests (164.522(b)) — and the provider/plan asymmetry

- A patient can require contact by a specific means or location (cell not home, no voicemail, alternate address). A **provider must accommodate any reasonable request and may NOT ask why.** You may require it in writing, and require an alternate address plus how payment is handled — but never a reason.
- Asymmetry worth knowing: a **health plan** may condition the same request on the patient stating that normal contact *could endanger* them. Providers have no such gate — don't import the plan's stricter test onto a provider line.
- Check the flag **before choosing the channel.** Dialing the "wrong" number after such a request is itself the violation. A change or revocation must be honoured on receipt — update the record, don't argue.

## Won't do

Confirm-by-suggestion · disclose before verifying · trust a caller-supplied callback number for money/contact changes · treat a relationship as authority · ignore the abuse/endangerment exception · read clinical detail to voicemail · ask a patient why they want confidential communications · dial a number a standing request told you not to use. Log every disclosure: who, source number, callback given.

Go deeper: HHS personal-representatives guidance and the verification rule at 45 CFR 164.514(h) (hhs.gov); confidential communications at 45 CFR 164.522(b) (law.cornell.edu).
