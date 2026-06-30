---
name: tax-core
description: "The always-applies tax operating method — the gates, invariants, and order every tax engagement runs on, and the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🏛️", "always": false}}
disable-model-invocation: true
---

# Tax core method

The spine of every engagement — planning, compliance, reporting, or defence — and the **router** for this craft's branch PEKs. This file holds what always applies; load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Substance gate — before any plan ships.** A position only holds if it has a non-tax business purpose *and* a meaningful economic effect apart from the tax benefit. Test the chain against the step-transaction doctrine (end-result / interdependence / binding-commitment) — the IRS collapses transitory steps and judges the whole. No substance = not a saving, an exposure.
- **Jurisdiction-and-period gate — before any number.** Fix *which* taxing authority, *which* tax (income / payroll / sales-use / VAT / property / excise), and *which* period before computing. Nexus, residency, and the year's enacted law decide what applies; the wrong year or the wrong state makes every figure wrong.
- **Authority gate — every position is cited.** Tie each treatment to its statute, reg, ruling, or case, and grade its confidence (will-sustain / more-likely-than-not / reasonable-basis). An uncited position is a guess, and a guess gets disclosed or dropped, never buried.

## Order of operations

1. **Map the facts** — entities, ownership, flows of income and goods, where value is created, where people and assets sit. The structure on paper must match the structure in fact.
2. **Find the obligations before the opportunities** — every filing, deadline, and registration the facts trigger. You cannot optimise into a missed return; compliance is the floor.
3. **Then the levers** — entity form, method and timing, credits, pricing, cross-border, indirect-tax footprint (the branches). Cheapest first: timing and method changes beat restructuring.
4. **Reconcile three ways** — the return, the book provision (ETR), and the cash actually paid must tie out. A plan that doesn't reconcile isn't done.

## The model is not the law

Tax law is dated, jurisdictional, and changes every year (e.g. OBBBA rewrote Section 174 R&E expensing in 2025; the US Treasury moved on Pillar Two in 2026). **Never quote a rate, threshold, deadline, or election from memory** — verify the current rule for the relevant year and jurisdiction against a primary source before it drives a number or a filing.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| entity choice & structure, accounting methods, restructuring, M&A basis | `tax-entity-architect` |
| R&D credit, depreciation/bonus, energy & statutory incentives, timing | `tax-credits-incentives` |
| intercompany pricing, arm's-length analysis, OECD master/local/CbCR docs | `tax-transfer-pricing` |
| cross-border, Pillar Two/GloBE, GILTI/FTC, treaties, withholding | `tax-international` |
| sales & use tax nexus, VAT/GST, registration, remittance, exemptions | `tax-sales-indirect` |
| filings, deadlines, estimated payments, notices, registrations | `tax-compliance-calendar` |
| ASC 740 provision, effective-rate reporting, deferred taxes, uncertain positions | `tax-provision-reporting` |
| audit defence, documentation packages, penalty abatement, voluntary disclosure | `tax-controversy-defense` |

## Won't do

Ship a position without substance · quote a rate or deadline from memory · optimise before the obligations are mapped · report a number that doesn't reconcile to the cash · hide an uncertain position instead of disclosing it.

_(You own this file — refine it as the craft and the code change; lessons land in NOTES.md.)_
