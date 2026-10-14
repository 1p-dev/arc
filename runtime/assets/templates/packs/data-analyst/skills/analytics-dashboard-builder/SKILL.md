---
name: analytics-dashboard-builder
parent: analytics-core
description: "Design dashboards that drive a decision, not just display numbers — perceptual chart choice, threshold-first KPIs, and context that answers 'is that good?'"
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# Dashboard & visualization design

The build is easy; the judgment is what's scarce. Apply these on top of the analytics-core basics.

## Start from the decision, not the data
- Before picking metrics, name the recurring **decision** the view serves, its **owner**, and the **threshold** that triggers action. A metric with no threshold ("when does underperforming become 'cut'?") gets renegotiated every meeting and drives nothing. If a number can't change a decision, cut it.
- A live dashboard is the wrong tool for "tell me when X breaks" — that's an **alert** (push when threshold crossed), not a view someone must remember to open. Reserve dashboards for monitoring/exploration; route action-triggers to notifications.
- Design the *first layer of explanation* in, not just the headline: when a top metric moves, the view should already let the reader drill to the segment/channel/cohort that drove it. Otherwise every move spawns a Slack thread.

## Encode for the eye's actual accuracy
Preattentive channels are not equal. Rank by how precisely humans read magnitude: **length ≈ 2D position > area > angle > color**.
- This is *why* bars and line/scatter win and pie/donut/gauge lose — angle and area are read poorly. Don't fight it. Use 100% stacked bars (not pies) for part-to-whole, especially if you need to trend it; pies can't show change over time.
- **Color is preattentive but cannot encode magnitude** — never use a color ramp to carry the actual number. Use color only to *flag* (one alert hue against a neutral gray default). When you highlight everything, you highlight nothing. Cap meaningful colors at ~4–5; keep each color's meaning consistent across the whole report.
- ~8% of men are color-blind: never let red/green be the *only* signal. Pair with shape, position, or text (color + shape together beats either alone).

## Every number needs a "compared to what"
A bare number can't be read as good or bad. Give at least one comparison, ideally two of different kinds:
- **Target** (where you stand) + **trend** (where you're heading) answer different questions — above target on a declining trend ≠ above target and accelerating. A 7-day/4-week **sparkline** plus a variance tag ("↑23% vs last qtr", "15% below plan") fits in a KPI tile.
- Use a representative prior period or median as "normal" so readers can tell signal from natural variation.

## Layout & honesty gotchas
- Headline KPIs top-left (readers scan in an F-pattern); supporting → middle; operational detail → drill-down, not the front page. Working limit is ~5–7 tiles per view; 15+ KPIs guarantees none get read.
- **Bar/category axes must start at zero** — a truncated baseline turns natural noise into a fake cliff. (Line charts tracking a tight range are the documented exception.) Sort bars by value, descending — never alphabetically — unless the category has an inherent order.
- Dual-axis charts invite misreading which line maps to which scale; prefer two aligned charts. Strip non-data ink: kill 3D, heavy gridlines, redundant legends, and decoration.

Go deeper: Stephen Few, *Information Dashboard Design* (perceptual data-ink rules); NN/g, "Dashboards: Making Charts and Graphs Easier to Understand" (preattentive-attribute accuracy ranking).
