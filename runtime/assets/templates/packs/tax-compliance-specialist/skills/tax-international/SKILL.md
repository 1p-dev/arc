---
name: tax-international
parent: tax-core
description: "Cross-border position — NCTI (ex-GILTI)/FTC, treaties/withholding, Pillar Two top-up — where the rule for the year and the jurisdiction IS the answer, and 2025→2026 just rewrote it."
metadata: {"player-one": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# International & cross-border

tax-core owns the jurisdiction-and-period gate and "the model is not the law" — both bite hardest here, where two tax systems touch the same dollar. The headline trap: most of what's in training data is pre-OBBBA and pre-side-by-side, i.e. wrong for 2026.

## "GILTI" is a dead term — OBBBA renamed and re-rated it for years beginning after 12/31/2025

- It's now **NCTI** (Net CFC Tested Income); FDII is now **FDDEI**. An agent saying "GILTI, 10.5%, §250 50% deduction" is quoting expired law. For 2026: §250 deduction drops to **40% → 12.6% effective NCTI rate** (14% top-line), FDDEI 33.34% → 14%.
- **The QBAI / deemed-tangible-return exemption is repealed.** This is the sleeper that moves the needle: capital-intensive CFCs (factories, real assets) that produced little or no GILTI now throw off **full NCTI inclusions**. Flag any model assuming tangible assets shelter foreign income — that planning is dead.
- **FTC haircut on deemed-paid foreign taxes: 20% → 10%** (90% creditable). Still no carryover and no cross-basket use — excess NCTI-basket credits expire at year-end. The lever is matching income to credits within the limitation, not maximizing foreign tax.
- **Counterintuitive FTC win:** interest and R&E are **no longer allocated to the NCTI basket** (they go to US-source). That *preserves* foreign-source income in the limitation, raising usable FTC. Don't "clean up" by re-allocating them.

## Treaties / withholding: the rate isn't the work — qualifying for it is

- Reduced dividend/interest/royalty rates and PE thresholds live in the **specific bilateral treaty**, never a generic table. The win or loss is the **Limitation-on-Benefits** test (W-8BEN-E lines 14-15) plus beneficial ownership — a holding-co structure that flunks LOB gets full 30%.
- W-8 goes to the **withholding agent, never the IRS**, before first payment; a defective form means over-withholding and a slow refund slog under Pub 515. Treat treaty relief as a documentation problem, not a rate lookup.

## Pillar Two: the US "side-by-side" exemption is real but narrow — and not retroactive

- Per the OECD package (Jan 2026), US-parented groups elect **deemed-zero top-up under IIR and UTPR** for fiscal years beginning on/after 1/1/2026. The US is currently the *only* qualified side-by-side regime.
- **QDMTTs are NOT carved out.** Domestic minimum top-up taxes still hit US-group profits in every implementing jurisdiction. And **2024-2025 had full IIR/UTPR exposure** — the exemption doesn't apply backward. "US companies are exempt from Pillar Two" is wrong on both counts.
- NCTI is treated as a **blended CFC tax** under GloBE (aggregate, not per-jurisdiction); QDMTT is applied *before* CFC taxes in the ordering. Group revenue gate stays €750M.

## Won't do

Quote "GILTI" / 10.5% / QBAI shelter for 2026 · treat the NCTI-basket FTC as cross-basket or carryforward · re-allocate interest/R&E into the foreign basket · claim a treaty rate without LOB + beneficial-owner support · say US groups are exempt from Pillar Two (ignores QDMTT and pre-2026) · quote any rate from memory without dating it.

Go deeper: OECD GloBE side-by-side package (Jan 2026) and the specific bilateral treaty are primary; for OBBBA mechanics, the EY/BDO/Grant Thornton 2026 international guides. Date every figure.
