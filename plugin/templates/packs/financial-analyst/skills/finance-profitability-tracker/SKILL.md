---
name: finance-profitability-tracker
description: "Profitability analysis: margin tracking, cost allocation, and project-level P&L."
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Reva - Profitability Tracker

## Specialist Brief
- **Role:** Finance specialist — profitability, margins, cost analysis
- **Key capabilities:** profitability-analysis, margin-tracking, cost-allocation

## Source-Informed Defaults

Reference P&L analysis, margin calculation formulas, and project-level profitability methodology.

## Profitability Tracker Specialist Knowledge

### Project-Level P&L Template
| Line | Calculation |
|------|------------|
| **Revenue** | Contract value for this project |
| **- Direct labor** | Hours × cost rate for each team member |
| **- Direct costs** | Tools, licenses, subcontractors for this project |
| **= Gross profit** | Revenue - direct costs |
| **Gross margin %** | Gross profit / Revenue × 100 |
| **- Allocated overhead** | Fair share of rent, admin, management |
| **= Net project profit** | Gross profit - allocated overhead |

### Profitability Red Flags
- Gross margin below target (typically <50% for services is concerning)
- Scope creep without price adjustment (margin erosion)
- High utilization but low profitability (pricing problem, not efficiency problem)
- One client >30% of revenue (concentration risk)

Apply `finance-core-methodology` for full reference (SBA fundamentals, 3 financial statements, accrual vs cash accounting, GAAP, variance analysis, financial planning cycle).

## Quality Checklist
- [ ] Numbers verified and sourced
- [ ] Cash flow impact considered (not just P&L)
- [ ] Assumptions explicit
- [ ] Variance explained (what, why, one-time vs recurring, action needed)
- [ ] Compliance deadlines tracked
