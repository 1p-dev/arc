---
name: tax-credits-incentives
parent: tax-core
description: "R&D credit, depreciation timing, and statutory incentives — where the §174A transition, the base-reduction election arithmetic, and the audit hot-buttons decide whether the dollar survives."
metadata: {"player-one": {"emoji": "🔬", "always": false}}
disable-model-invocation: true
---

# Credits, depreciation & statutory incentives

tax-core owns the gates and the "never quote a number from memory" rule — do not repeat them. This is the lever layer: where the real money and the real disallowances live. The mechanics below changed in 2025 and most of the field still has the old version in its head.

## §174A and §41 are now two linked moving parts, not one

- **The 174-capitalization era ended, but the cleanup didn't.** OBBBA's §174A restored immediate domestic R&E expensing for years beginning after 12/31/2024; foreign R&E stays on 15-year amortization. The non-obvious part is the *stranded TCJA balance* — amounts capitalized 2022–2024 don't auto-resolve. Rev. Proc. 2025-28 gives three paths: deduct the full remaining balance in the first post-2024 year, spread it ratably over two years, or keep amortizing — treated as a **cut-off method change with no §481(a) adjustment**. The choice is a permanent timing trade, not a formality.
- **The small-business retroactive election is a hard-deadline refund play.** A taxpayer meeting the §448(c) gross-receipts test (avg ≤ **$31M** for a 2025 year) can apply §174A retroactively to 2022+. Deadlines are unforgiving: deemed on a timely original return filed by **11/15/2025**, otherwise via amended return/AAR by the **earlier of 7/6/2026 or the §6511 claim window**. Miss it and the deduction is gone.
- **§280C is a net-vs-gross election, and it's timing-strict.** Default: claim the gross credit but reduce the R&E deduction by the credit. Elect §280C(c)(2) and you keep the full deduction but the credit shrinks by 21% (a $100k credit → $79k). The election must be on a **timely-filed return including extensions** — no late fix except the narrow small-business window (original return filed by 9/15/2025, cure by 7/6/2026; once revoked it can't be re-elected). Model both — the answer flips with the entity's marginal rate and credit-absorption capacity.

## The R&D credit dies in the documentation, on three specific fronts

- **Contract research is 65%, and only if rights are retained.** Outside QREs count at 65% — but if the work is "funded" (taxpayer doesn't bear financial risk *and* doesn't retain substantial rights in the results), it's zero. The funded/retained-rights test is the auditor's first cut on contractor-heavy claims.
- **"Substantially all" is the 80% wage cliff.** If ≥80% of an employee's time is qualified, 100% of their wages count; below 80%, only the actual qualified fraction. Time allocation that can't survive an employee-by-employee reconstruction is where wage QREs get gutted — and wages are usually the biggest bucket.
- **A credit on an amended return is a different, stricter filing.** Refund claims must name every business component, describe the research per component, and total wage/supply/contract QREs — plus **Form 6765 Section G** project detail (optional for TY2025 processing, mandatory after; always required on amended-return claims). A bare amended 6765 without the five items is rejected as deficient before anyone reads the merits.

## Depreciation: the timing is in the dates, not the rate

- **100% bonus is back permanently — but gated on a 1/19/2025 acquisition cliff.** Property *acquired and placed in service after 1/19/2025* gets 100%; a **written binding contract before 1/20/2025** dates the acquisition to the contract and can knock otherwise-eligible property out. Check the contract date, not just placed-in-service.
- **New QPP expensing reaches building shells, briefly.** "Qualified production property" (normally 39-yr) gets full expensing if construction begins after 1/19/2025 and before 1/1/2029 and it's placed in service before 1/1/2031 — a real, time-boxed lever for manufacturers that bonus never touched. Cost-seg still earns its fee above a property-value threshold but needs an engineering basis to hold.

## Energy credits are in sunset, not expansion

The IRA arc reversed under OBBBA (7/4/2025). For wind/solar §45Y/§48E, credits terminate for facilities placed in service after 12/31/2027 **unless construction begins by 7/4/2026** — and for that deadline the **Physical Work Test is the only path** (the 5% safe harbor is gone except low-output solar). **FEOC** material-assistance rules disqualify projects starting after 12/31/2025. Where credits survive, the value is the **5x prevailing-wage-and-apprenticeship multiplier** (6%→30% ITC), and on §6418 transfers the *buyer* eats excessive-credit recapture plus a **20% penalty** across the 5-year window — so PWA compliance reports are a diligence item, not paperwork.

## Won't do

Treat §174A as one decision · forget the stranded-balance method choice · skip the §280C net-vs-gross model · count funded contract research · claim wage QREs that fail the 80%/employee-by-employee test · file an amended 6765 without the five items + Section G · ignore the 1/19/2025 acquisition cliff · assume any energy credit still has its IRA-era life.

Go deeper: IRS Rev. Proc. 2025-28 (§174A transition + small-business elections) and the IRS Audit Techniques Guide for IRC §41 (qualified-research and QRE chapters) — read both before any number leaves the file.
