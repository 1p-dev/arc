---
name: finance-cash-flow-planner
parent: finance-core
description: "The 13-week direct-method cash view, runway/zero-cash discipline, and the liquidity gotchas that compound into a covenant breach."
metadata: {"player-one": {"emoji": "📉", "always": false}}
disable-model-invocation: true
---

# Cash-flow, runway, and the 13-week view

Cash forecasting is its own discipline, separate from the accrual model: it answers *will the bank balance go negative, and which week*. Drivers, tie-out, and scenarios come from finance-core — this is what's specific to liquidity.

## The 13-week, direct-method

- **Direct method only** (receipts minus disbursements, by week) — never derive near-term cash from an indirect P&L bridge. Open on the **bank/collected balance**, not the GL book balance; they differ by outstanding checks and deposits in transit.
- **Two zones, not one.** Weeks 1–4 are *locked* — driven off the actual AR/AP ledger, open POs, and confirmed payroll/debt dates; target variance 5–10%. Weeks 5–13 are *directional*; 15–20% variance is normal and fine — don't fake precision you can't have.
- **Forecast collections on payment behavior, not terms.** If DSO is 45 days, do not model Net-30. Stated terms are a ceiling; a customer 15 days late every month will be late again. Anchoring to terms is the single biggest source of systematic optimism.
- **Float is real cash timing.** Model the *deposit/clear* date, not the invoice or order date: ACH 1–2 business days, checks 2–5, wires/international 2–5. A Friday "received" that clears Tuesday is next week's cash.
- **Segregate restricted cash into its own row** — sweep accounts, tax/payroll reserves, escrow, customer deposits, merchant holdbacks, compensating/collateral balances. It's "yours" but unavailable; netting it into operating cash hides the real floor.

## The gotchas that bite

- **Double-counting.** Same dollar booked as both "AR collections" and "other receipts," or an intercompany move counted as an outflow at one entity and inflow at the other without netting. Categories must be mutually exclusive and tie to total bank activity.
- **Lumpy non-P&L outflows** are what blow up an otherwise-fine forecast: quarterly estimated taxes, sales-tax remittance, the payroll trust-fund deposit (missing it is *personal* liability), severance, option-exercise cash, one-time settlements, annual insurance/renewals. The ABI's canonical case: a debtor budgeted $10k/week for property tax and got hit with a single $260k bill in week 1.
- **Optimism is asymmetric.** Management reliably *overstates receipts and understates disbursements*. A "minor" 1–2% weekly bias on each side compounds — it can move the projected cash-out week from 8 to 4.

## Variance — the credibility test

The metric lenders and boards trust is **cumulative variance against the forecast issued 4–8 weeks prior**, by line, not this-week-vs-this-week noise. Roll the model every week (drop the actual week, add a new week 13). Reconcile the weekly cash forecast back to a weekly EBITDA forecast so the profit and liquidity stories agree. In distress, a DIP/forbearance **variance covenant** typically tests *disbursements only* (excluding professional fees) on a cumulative trailing window with a ~10–15% permitted band plus a minimum-liquidity floor, reported every Friday — breach it and the loan is in default regardless of the balance.

## Runway and the zero-cash date

- Runway = cash ÷ **net** burn (gross burn minus revenue), never gross. Report the **zero-cash date** as a calendar date, not "~12 months."
- **Default-alive vs default-dead** is the real question: at current growth and burn, does revenue cross expenses *before* cash hits zero? If only the zero-growth path survives, you're default-dead and need capital.
- 2025–26 reality: median gap between rounds is ~700 days, so the working target is **24–30 months** of runway, not the old 18; under 12 is danger — raise or cut now. Fundraising itself burns 3–6 months, so start while still default-alive.
- Structural lever that needs no new capital: shorten the cash-conversion cycle (DSO + DIO − DPO). DSO reduction is highest-ROI; stretching DPO works only inside supplier tolerance or it backfires into COD terms.

Go deeper: MERU, *Improving Lender Cash Flow Reporting* (cumulative-variance discipline); American Bankruptcy Institute, *Taking a Fresh Look at DIP Budgeting*.
