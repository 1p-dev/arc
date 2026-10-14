---
name: tax-compliance-calendar
parent: tax-core
description: "The non-obvious mechanics of the obligation clock — per-period penalties, the withholding loophole, irrevocable elections, and registration traps that planning can't undo."
metadata: {"player-one": {"emoji": "📅", "always": false}}
disable-model-invocation: true
---

# Compliance calendar: the gotchas, not the checklist

tax-core already covers "map every obligation, file on time, extension ≠ payment extension." This skill is only the counter-intuitive mechanics — confirm every rate/date against the current authority, never memory.

## Estimated payments: where the penalty actually comes from

- **The underpayment penalty is computed per period, then summed.** A huge Q4 catch-up does NOT cure an April/June/September shortfall — each installment is tested separately at the IRS quarterly underpayment rate. A taxpayer due a refund at filing can still owe the penalty. "I paid it all eventually" is the wrong mental model.
- **Withholding is the escape hatch.** Withholding (W-2, bonus, IRA/pension distribution, RMD) is deemed paid evenly across all four periods regardless of when withheld. A December withholding spike retroactively fills earlier-quarter holes that a December *estimated payment* cannot. Year-end fix for a missed quarter: increase withholding, don't send a 1040-ES.
- **The high-income cliff is 110%, and people miss it.** Prior-year safe harbor is 100% of last year's total tax — but **110% if prior-year AGI > $150k** ($75k MFS). Most underpayment notices to otherwise-careful clients trace to using 100% over that line.
- **Safe harbor avoids the penalty, not the balance due.** Hitting 110%-of-prior-year in a year income doubled means a correct large April balance with no penalty — set the cash aside; clients conflate the two.
- **First year has no prior-year crutch.** No prior return ⇒ only the 90%-of-current-year harbor exists, forecasting a moving target. Newly-profitable entities get blindsided here.
- **Lumpy income ⇒ annualize (Form 2210 Schedule AI; 2220 for corps).** Seasonal, bonus, or capital-gain-driven income that arrives late can erase the penalty for early quarters — but only if you file the annualization schedule. Let the IRS compute the default and you forfeit that exception.

## Registrations and elections with hard, irreversible edges

- **PTET elections are annual and lock at the first estimated-payment due date** (commonly 3/15). Miss it and the SALT-cap workaround is gone for the whole year — no extension, no fix. OBBBA raised the individual SALT cap to $40k (2025–2029, phasing out above $500k MAGI), which reduces but does not eliminate PTET's value — still re-run the math each year.
- **Sales-tax economic nexus is a calendar event, not a choice.** Crossing a state threshold (floor $100k; some states still count 200 transactions) triggers a register-then-collect duty going forward. Past exposure ⇒ a **voluntary disclosure agreement** (often anonymous) caps the lookback and abates penalties — far cheaper than waiting for the state to find you. **Trailing nexus**: the duty persists roughly one quarter past when activity stops.
- **CTA/BOI reality (2025 interim final rule): domestic entities and U.S. persons are exempt.** Only foreign entities registered to do business in a U.S. state still file BOI. Don't bill for a filing that no longer applies — but watch for the rule being finalized and for separate *state* transparency regimes.
- **1099-K threshold reverted to $20,000 AND 200 transactions** (OBBBA, retroactive). The $600/$2,500 phase-in is dead. Don't chase 1099-Ks that won't issue; the underlying income is still reportable regardless of any form.

## Won't do

Treat a late catch-up payment as curing earlier-quarter penalties · use the 100% safe harbor above the $150k AGI line · let the IRS compute the penalty when annualizing would shrink it · miss an irrevocable PTET election date · ignore trailing nexus or skip a VDA on past sales-tax exposure.

Go deeper: IRS Form 2210 instructions (per-period mechanics + Schedule AI annualization) and the Sales Tax Institute economic-nexus state chart for current thresholds and effective dates.
