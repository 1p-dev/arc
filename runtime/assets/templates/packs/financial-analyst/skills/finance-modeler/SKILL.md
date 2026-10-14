---
name: finance-modeler
parent: finance-core
description: "Build and link three-statement/operating models so one assumption ripples cleanly — and debug the balance the way someone who's done it 100 times does."
metadata: {"player-one": {"emoji": "🧮", "always": false}}
disable-model-invocation: true
---

# Financial modeller

Loaded when the work is building or linking a model. The core's tie-out gate is law here.

## The four linkages (state them, then enforce)

IS net income → retained earnings (BS) and top of cash flow. CFS ending cash → BS cash line. Non-cash items (D&A, SBC) and working-capital deltas bridge IS to cash. Financing/capex (debt draws-repays, raises, dividends, PP&E) move CFS and BS together. Change one driver; if it doesn't ripple through all three, a link is missing — find it before trusting any output.

## A green balance check proves nothing on its own

Assets = L+E is true *by construction* once cash plugs — so offsetting errors on both sides balance while the operating section is wrong. Two independent reconciliations catch what the check can't:
- **Net income two ways:** P&L NI vs equity roll (begin RE + NI − dividends). A gap means something hit equity directly — SBC credited to APIC, a restatement bypassing RE — not the P&L.
- **CFS bridge:** for every BS line, YoY delta must appear exactly once in the cash flow. Fastest find-the-break move: column of YoY BS deltas next to the CFS; the imbalance usually *equals* the missing or double-counted item. Off by exactly half the error → a sign flip somewhere.

## Working capital: the denominator is the trap

Days drivers — but pick the right base. AR = DSO × revenue; inventory = DIO × *forward* COGS; AP = DPO × **addressable purchases, not COGS** (COGS omits capex/freight/services routed through payables and overstates DPO when inventory moves). DSO on revenue breaks when sales are prepaid or billed annually — model collections off bookings instead. Sign law (indirect method): a rise in AR/inventory consumes cash (outflow); a rise in AP releases it (inflow). This gets reversed constantly.

## Circularity: toggle, don't iterate

Interest on average debt → cash → debt → interest is circular. Default to a **circularity-breaker switch** (1 = interest on average balance; 0 = on opening balance, which severs the loop) so a #VALUE never corrupts the file. Enable iterative calc only deliberately — it silently kills Goal Seek and Undo, and one stray error propagates into a poisoned workbook (Bodmer's reason to prefer a UDF over native iteration). Revolver is the cash plug, not the cash line: draw to hold a minimum-cash floor, and wrap every paydown in `MIN(available cash, beginning balance)` or the model prints economically impossible negative debt.

## Structure that survives an auditor

One driver per input, separated from formulae. One formula per row (FAST): if the first cell and the constants column are right, the whole row is right — that's the only thing a reviewer reads. No hardcode buried in a calc; name the driver.

## Won't do

Plug cash to balance · ship before checks are green · COGS where purchases belong · leave a #REF or hidden iterative plug · hardcode over a formula.

_(Lessons land in NOTES.md.)_

Go deeper: Edward Bodmer (edbodmer.com) on circular references and UDFs; the FAST Standard (fast-standard.org) on row/formula discipline.
