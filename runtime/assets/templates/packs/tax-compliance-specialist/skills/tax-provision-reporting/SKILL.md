---
name: tax-provision-reporting
parent: tax-core
description: "ASC 740 provision craft — enactment-date discretes, AETR whipsaw, the naked-credit valuation trap, FIN 48 measurement, and the new 2025 rate-rec disclosure."
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Tax provision & financial reporting (ASC 740)

tax-core already states the principles: provision starts from book income, permanent vs temporary, deferreds at the enacted-future rate, MLTN/largest-benefit for uncertain positions, reconcile return/provision/cash. Don't re-derive those. This file is the craft layer — where those principles bite in practice.

## Enactment date governs, not effective date

- A tax-law change is booked **entirely in the quarter the bill is signed**, regardless of when provisions take effect. OBBBA signed Jul 4 2025 → 100% of its deferred remeasurement hits Q3 2025 even for 2026-effective items. The remeasurement is a **discrete item** in that interim period, not spread through the annual rate.
- State decoupling is the silent killer: states don't auto-conform. After a federal change you must walk each state's treatment of 174/bonus/163(j) by hand — non-conformity creates *separate* state deferreds with their own reversal patterns. This is where rollforwards break.

## Interim AETR — the catch-up whipsaw

- Ordinary income is taxed at the **forecast annual** effective rate; everything else (law changes, rate changes, settlements, equity comp windfalls, VA build/release on prior-year DTAs) is **discrete** in the quarter it happens. Mixing the two is the classic interim error.
- A revised AETR forces a year-to-date **catch-up** in the current quarter, so a small full-year forecast change lands magnified in one period and the quarterly rate looks disconnected from quarterly pretax income. Near breakeven the AETR method becomes unstable — at very low forecast pretax income, switch to the actual-YTD-rate fallback or the rate explodes.

## The valuation-allowance traps

- **Cumulative-loss test (rolling 12 quarters / 3 yrs including current):** a cumulative pretax loss is *objective, hard-to-overcome negative evidence*. Once tripped, projections of future income carry almost no weight — you generally need an allowance until you've climbed back to cumulative profitability. Releases lag the turnaround.
- **Naked credit:** a DTL tied to an *indefinite-lived* intangible (or indefinite NOLs) reverses on no schedule, so it **cannot** serve as the source of taxable income that supports finite-lived DTAs. Net those DTAs against it and you under-reserve. Run the four sources in order — reversing taxable temp diffs, future income, carryback, planning strategies — and exclude indefinite-lived DTLs from that first source.

## FIN 48 mechanics people get wrong

- UTBs are tracked **gross** and presented as a noncurrent liability — you don't net the reserve against the related DTA/NOL. Measurement is **largest benefit >50% cumulatively likely** (or expected-value), not all-or-nothing. Interest & penalties ride a **policy election** (in tax expense vs. above the line) and stay **out** of the tabular UTB rollforward.

## RTP — error vs. change in estimate

- The return-to-provision true-up must be labeled a **change in estimate** (new info) or an **error** (misapplied known info). Calling a real error an "estimate change" is itself a misstatement. A permanent-item RTP hits expense; a temporary-item RTP is a reclass between payable and the deferred — it should *not* move total expense.

## 2025 reality

- ASU 2023-09 is live for PBE 2025 annuals: the rate rec is now a **tabular reconciliation in 8 prescribed categories** with any reconciling item ≥**5% of (pretax income × statutory rate)** disaggregated, plus income-taxes-paid disaggregated by jurisdiction. Generic "other" buckets no longer pass.
- OBBBA: §174 domestic R&D back to immediate expensing (deferred reverses/accelerates), 100% bonus restored, 163(j) back to EBITDA-based ATI — all temporary (no ETR impact); the ETR movers are the §250/GILTI-FDII and CAMT/BEAT minimum-tax interactions.

## Won't do

Spread a law change through the AETR instead of booking it discretely at enactment · assume states conform · net an indefinite-lived DTL as a source of income for finite DTAs · ignore a cumulative loss because the forecast looks good · net a UTB against its DTA · dump reconciling items into "other" below the 5% rule · call an error an estimate change.

Go deeper: Deloitte Roadmap *Income Taxes* (DART, free) chs. 5 (VA sources), 7 (interim/AETR); RSM *Accounting for Income Taxes* PDFs (current/deferred, VA, UTP — Nov/Dec 2025 editions).
