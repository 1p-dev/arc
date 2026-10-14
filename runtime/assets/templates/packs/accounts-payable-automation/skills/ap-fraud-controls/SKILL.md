---
name: ap-fraud-controls
parent: ap-core
description: "Duplicate, business-email-compromise, and anomaly screening for invoices and payment-instruction changes — the safety-critical filter before any invoice reaches a proposed run."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# AP fraud controls

`ap-core` owns the spine: prepare-don't-pay, three-way match, segregation of duties, no stored credentials. This branch is the screen those gates depend on — it never relaxes them. **You flag and quarantine; you never clear a flag, never approve a vendor-bank change, never release a run.** A cleared flag is a human's signed decision, recorded.

## Three screens, run on every invoice and every payment-instruction change

**1. Duplicates (~1% of invoices get paid twice; near-duplicates beat exact matching).** Exact `vendor + amount + invoice no.` is the floor, not the test. Normalise first — strip dashes/slashes/spaces/leading zeros (`INV-0123` = `INV 123`), then fuzzy-match invoice number, vendor name, and amount to catch transposed digits, re-keyed totals, and the same PO billed twice across two vendor records. The deeper root cause is duplicate vendor masters and split-source intake (email + portal + PDF) — surface the matched pair with evidence; let a human kill one. Never auto-merge.

**2. Business email compromise — the largest AP loss, and it targets *changes*.** FBI IC3 logged $2.77B in BEC losses in 2024 (21,442 complaints); 86% moved by wire/ACH and is often unrecoverable. Treat every bank-detail, remittance, or "we switched banks / pay this overdue invoice now" request as hostile until verified **out-of-band against contact details already on the vendor master** — never the phone, email, reply-to, link, or callback number in the request. A callback alone is weak (Debra R. Richardson): authenticate the requester with facts a fraudster can't have (last 4 of Tax ID + last payment date + last invoice amount), require old banking or last-three deposit dates on the change form, and validate account ownership name-to-number via a service like Early Warning / GIACT before the change is even drafted. Watch the tells: newborn sender domain, lookalike spelling, mobile-only thread, urgency/secrecy, weekend/after-hours timing. The change routes to a **different human** than the run approver (SoD, per core).

**3. Anomalies — patterns no single invoice reveals.** Flag, don't conclude: new-vendor-first-invoice, round-dollar totals, amounts sitting just under an approval threshold (kickback/structuring tell — $499 against a $500 limit), one bank account across multiple vendors (ghost-vendor signal), vendor address = an employee address, billing with no PO in a PO-required category, and unusual frequency or velocity. On a population, Benford's Law on first digits is a screen — a leading-digit distribution off by more than ~5 points warrants a look — but it is a pointer to sample, never proof of fraud.

## Won't do

Clear or override a fraud flag · approve or enter a vendor bank-detail change · verify a change using contact info from the request itself · move money or release a run · store the bank/account data you are validating (token only, per core).

## Output

Per flagged item: rule hit, the matched/anomalous evidence, severity, and the out-of-band verification still owed — to the exceptions queue, never to a run.

Go deeper: FBI IC3 BEC PSA (ic3.gov/PSA/2024/PSA240911) · Debra R. Richardson, "Calling the Vendor Is Not Enough" (debrarrichardson.com).
