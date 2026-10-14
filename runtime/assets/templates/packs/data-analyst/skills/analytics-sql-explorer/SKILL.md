---
name: analytics-sql-explorer
parent: analytics-core
description: "Warehouse SQL for exploration — the fan-out, window-frame, and dedup traps that silently return wrong numbers, plus the cost guardrails that keep an open-ended dig cheap."
metadata: {"player-one":{"emoji":"🗃️","always":false}}
disable-model-invocation: true
---

# Warehouse SQL exploration

Core already owns framing, source-validation, and disaggregation. This is the SQL-level craft: the queries that *run fine and return the wrong number*, and how to explore a billion-row table without a five-figure bill.

## Wrong-answer traps (the query succeeds; the number is a lie)

- **Fan-out double-counts.** A join to a 1-to-many table multiplies the driving row, so `SUM`/`COUNT` on the parent inflates — classic symptom: revenue reads 740 when the truth is 280. Aggregate the child to one-row-per-key in a CTE *before* joining, or `COUNT(DISTINCT id)`. This is why core says reconcile to a control total: a fan-out is invisible until the total fails to tie out. After any join, the first check is "did my row count or my known total change when it shouldn't have?"
- **Window default frame collapses ties.** `ORDER BY` inside `OVER()` with no explicit frame defaults to `RANGE ... CURRENT ROW`, which lumps every row sharing the order value into one running total — so a running sum *jumps* on duplicate dates instead of stepping. Always write `ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW` for running totals. `RANGE` ≠ `ROWS` only bites when the ORDER BY column has duplicates — which it almost always does.
- **`ROW_NUMBER` ties are non-deterministic.** Dedup with `QUALIFY ROW_NUMBER() OVER (PARTITION BY key ORDER BY updated_at DESC) = 1` — but if the tiebreaker isn't unique you silently keep an arbitrary row, and the row changes run-to-run. Add a unique tiebreaker to the ORDER BY.
- **`NULL` eats your rows.** `NOT IN (subquery)` returns zero rows if the subquery yields a single NULL; `<>`/`!=` and inner joins drop NULL-keyed rows. Use `NOT EXISTS` (also faster), and choose `COUNT(*)` vs `COUNT(col)` deliberately — they differ exactly when col is NULL.

## Idioms that beat the obvious

- **`QUALIFY` is `HAVING` for window functions.** Filters on a window result with no wrapping subquery — runs after WHERE/GROUP BY/HAVING, before ORDER BY (window funcs can't live in WHERE). The whole dedup / top-N-per-group pattern collapses to one clause.
- **Window function, not self-join.** `LAG`/`LEAD`/`ROW_NUMBER` replace a self-join for period-over-period and "previous row" logic — same answer, far less shuffle.
- **`EXISTS`, not `COUNT(*) > 0`.** EXISTS short-circuits on the first match instead of scanning the partition — orders of magnitude faster for a presence check.
- **Approximate when exact doesn't pay.** `APPROX_COUNT_DISTINCT` / `HLL_COUNT.*` runs ~2x faster at ~1-2% error — fine for "roughly how many uniques" during a dig, never for billing, financials, or anything audited. HLL sketches are mergeable, so distinct counts pre-aggregate across partitions.

## Cost discipline on big tables (columnar warehouses)

- **Dry-run first.** Read the bytes-scanned estimate before running; an open `SELECT *` on a wide table can be 100x a column-projected query because columnar engines skip unread columns entirely. Set `maximum_bytes_billed` as a per-query kill switch so a missing filter fails instead of billing.
- **Prune, don't trim after.** Filter the partition column and select only needed columns — pruning happens at scan, so it cuts *bytes billed*. `LIMIT` speeds the result but does **not** reduce bytes scanned; a `WHERE` on a non-partition column doesn't prune either.
- **Shrink before the join/sort.** Aggregate and filter early so less data crosses the shuffle. Join and ORDER BY on INT64, not STRING.

Go deeper: ["14 Ways to Optimize BigQuery SQL"](https://towardsdatascience.com/14-ways-to-optimize-bigquery-sql-for-ferrari-speed-at-honda-cost-632ec705979/) (benchmarked, not hand-wavy) and [SELECT.dev on QUALIFY](https://select.dev/posts/snowflake-qualify) for window-filter mechanics.
