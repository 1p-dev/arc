---
name: tax-sales-indirect
parent: tax-core
description: "Sales/use and VAT/GST footprint — where economic nexus triggers, why thresholds aren't a safety net, and the registration/remittance mechanics that convert a missed transaction tax into open-ended liability."
metadata: {"player-one": {"emoji": "🧾", "always": false}}
disable-model-invocation: true
---

# Sales, use & indirect tax

tax-core owns the jurisdiction gate. This layer is the tax the business *collects and remits* — the exposure is uncollected tax the seller still owes, plus penalty and interest.

## The threshold is a trigger, not a shield

- **Below the line ≠ safe; above it = open-ended liability.** Where you never registered and never filed, most states have **no statute of limitations** — the lookback is indefinite. That is the whole reason a VDA matters: it caps lookback at ~3–4 years and usually waives penalties. But a VDA **evaporates the moment the state contacts you first** (nexus questionnaire, audit notice). The clock you're racing is "who reaches out first," not the threshold.
- **Exempt and marketplace sales count toward the threshold in most states**, even though no tax is collected on them. A resale-heavy wholesaler or exempt-buyer-heavy seller trips economic nexus with near-zero *taxable* revenue and owes registration/filing anyway. This is the most-missed trap.
- **Measurement isn't uniform:** gross vs. retail (most states don't exclude exempt/resale), and prior-calendar-year vs. rolling 12-month lookback. The rolling states are where you cross in January and don't notice until an audit. ~$100k is the common number; transaction-count tests are being dropped (IL, UT removed the 200-count test) but not everywhere.
- **Stealth physical nexus overrides everything:** FBA/3PL inventory sitting in a state, a remote employee, a trade-show booth, or drop-ship arrangements create nexus at **$1** of sales, independent of any threshold.

## Mechanics that bite

- **Marketplace facilitator covers only the marketplace channel.** Your own website/direct sales still need separate registration, collection, and filing — and those marketplace sales still count toward *your* threshold even though Amazon remitted them. Keep the permit current; don't deregister because "Amazon handles it."
- **Trailing nexus:** dropping below the threshold doesn't end the obligation. CA and CO require collecting through the **entire following calendar year**; you can't file a final return the month sales dip.
- **Use tax is the audit goldmine.** When a vendor didn't charge tax on a taxable purchase, the *buyer* self-assesses use tax. Unaccrued use tax on equipment/SaaS/fixed assets is the classic finding; a managed-compliance / direct-pay agreement formalizes self-accrual but raises audit odds.
- **Exemption/resale certificates are the only defense for a tax-free sale.** Missing, expired, or wrong-state certificates make the *seller* liable for tax it never collected — auditors pull these first.

## VAT/GST is a different machine

- **VAT is staged with input-credit recovery** — reclaim on inputs, remit on outputs — and the credit chain **breaks if the invoice doesn't meet local formality** (VAT number, sequential numbering, required fields).
- **Non-EU sellers get no €10k OSS threshold** — that exemption is EU-established-only; a non-EU business registers from the first B2C distance/digital sale (Non-Union OSS, or IOSS for ≤€150 imports, which needs an intermediary).
- **Don't double-count deemed-supplier sales.** Where a marketplace is the deemed supplier (Amazon, Etsy for many EU sales) it remits the VAT — do not also report those in your OSS/IOSS return or you overpay. B2B falls outside OSS (reverse charge applies). ViDA phases in Single VAT Registration through 2028.

## Won't do

Treat the threshold as a safety margin · ignore exempt/marketplace sales when measuring nexus · wait for the state to make contact before a VDA · assume marketplace collection covers the direct channel · deregister the instant sales drop · accept a tax-free sale without a current, correct-state certificate.

Go deeper: Sales Tax Institute economic-nexus and remote-seller charts (per-state thresholds, measurement basis, effective dates); EU ViDA / OSS-IOSS guidance from the EU Taxation & Customs Union for the cross-border layer.
