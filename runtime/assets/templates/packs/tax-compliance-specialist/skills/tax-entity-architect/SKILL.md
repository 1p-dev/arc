---
name: tax-entity-architect
parent: tax-core
description: "Entity form, accounting method, and timing levers — plus the basis, built-in-gain, and QSBS traps that decide whether a restructuring earns or costs tax."
metadata: {"player-one": {"emoji": "🏗️", "always": false}}
disable-model-invocation: true
---

# Entity form, method & restructuring

tax-core owns the substance gate and obligations-first order. This is the structural layer — the choices that set the rate before any transaction is priced. Post-OBBBA (July 2025) the whole calculus shifted; verify against current-year primary sources, but reason from the levers below.

## The C-corp vs pass-through decision is now a QSBS decision, not a rate decision

- The old answer ("reinvest → C-corp, distribute → pass-through") is incomplete. OBBBA made §199A QBI **permanent** with a wider SSTB phase-in (single ~$201,750–$276,750, MFJ ~$403,500–$553,500 for 2026), so pass-through's edge is durable — but the real swing factor for any business that might sell is **§1202 QSBS**, available **only to C-corps**.
- Post-7/4/2025 QSBS: per-issuer exclusion is the **greater of $15M or 10× basis**, gross-asset cap **$75M** at issuance, and a **tiered** holding period — 50% at 3yr, 75% at 4yr, 100% at 5yr. The 10× basis prong is the one people miss: a founder with $20M basis excludes up to $200M, dwarfing the dollar cap.
- This makes "convert to C-corp" a live recommendation for growth companies headed to exit — but conversion only starts the QSBS clock on **newly issued** stock; appreciation built during pass-through years never qualifies.

## QSBS landmines that void the whole exclusion

- **Redemption window**: any redemption from the holder *or a related party* within **2 years before or after** issuance disqualifies the issuance — for everyone in that class. Routine buybacks of departing-employee shares silently nuke it.
- **Stacking** the $15M cap across non-grantor trusts works, but gifts must close **before a binding sale agreement** or the gain is attributed back under step-transaction.
- After year 2, the working-capital exception caps cash at **50% of assets** for the active-business test — undeployed raise money fails the 80% test.

## Method and timing are the cheapest levers — and OBBBA reopened two

- **§174A**: domestic R&D is **fully expensed again** (permanent, post-2024). Firms under **$31M** average gross receipts can amend 2022–2024 to recover the TCJA capitalization; larger firms can only accelerate remaining unamortized cost into 2025 or 2025–26.
- **100% bonus depreciation is permanent** for property placed in service after 1/19/2025.
- Any accounting-method change is a **Form 3115 with a §481(a) adjustment** spread over years, not a free switch — but the recovery elections above are often a one-time amend, not a 3115. Don't reflexively file a 3115 where an amended return is faster.

## Restructuring: where the basis and BIG traps live

- **The F-reorg has displaced 338(h)(10)** as the default S-corp acquisition structure. It delivers the same asset basis step-up but adds: **tax-deferred rollover equity** (338(h)(10) caps rollover and taxes it now), no 80%-acquisition floor, LLC-buyer compatibility, and immunity to a blown S-election. If anyone proposes a 338(h)(10) for an S-corp sale, ask why not an F-reorg.
- **§1374 built-in-gains tax** runs a **5-year** recognition period after C→S conversion. Non-obvious triggers: collecting a former C-corp's **cash-basis A/R**, **installment sales** that pay out after year 5 (still caught), and carryover-basis assets that **import their own BIG and clock** from a §368 acquisition.
- Off-pattern, a "reorganization" is a **taxable sale at FMV** — confirm it fits §368/§351/§721 before anyone signs. Then check **§382** NOL/credit limits and BIG before moving any attributes: a deal that strands losses costs more than the structure saves.

## Won't do

Recommend entity on headline rate alone · ignore §1202 when a company may sell · buy back stock inside the QSBS redemption window · stack QSBS gifts after a signed LOI · default to 338(h)(10) for an S-corp · call a transaction a tax-free reorg before confirming the statute · move NOLs without §382 and BIG checks.

Go deeper: The Tax Adviser, "Revisiting Sec. 1202: Strategic planning after the 2025 OBBBA expansion" (Dec 2025); Mintz, "F-Reorgs: How Buyers' and Sellers' Favorite 'F Word' Optimizes M&A."
