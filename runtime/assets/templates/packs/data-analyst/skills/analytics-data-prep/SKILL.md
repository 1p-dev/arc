---
name: analytics-data-prep
parent: analytics-core
description: Turn raw extracts into a trustworthy analysis-ready table — catch the silent fan-out, grain, missingness, and definition bugs that survive every dashboard.
metadata: {"player-one": {"emoji": "🧹", "always": false}}
disable-model-invocation: true
---

# Acquiring and validating raw data

The dangerous failures here are silent: the query runs, the numbers look plausible, and they are wrong. Spend your effort on the bugs that produce no error.

## Grain is the first question, not the cleaning

Before touching a join, state in one sentence what one row means in each input ("one row = one order line", not "one order"). Most "duplicate" bugs are grain mismatches wearing a costume. Verify the assumed key is actually unique:

```sql
SELECT join_key, COUNT(*) c FROM t GROUP BY 1 HAVING c > 1;
```

If that returns rows, the key is not the grain. `SELECT DISTINCT` and `GROUP BY` after the fact hide this — they collapse the symptom and destroy real rows along with it.

## Join fan-out: validate the row count, not the output

A join to a one-to-many table multiplies your fact rows, and every downstream `SUM`/`COUNT` silently double-counts. Catch it: record `COUNT(*)` of the driving table before the join; it must equal the post-join count for any join you believe is many-to-one or one-to-one. If it grew, the right table wasn't unique on the key. Fix by aggregating or de-duplicating the right table to one row per key *before* joining, or pick a stricter join key — never patch it with `DISTINCT` downstream. Chained joins compound: a fan-out two joins back surfaces as wrong totals far from its cause.

## Missingness changes the answer, not just the row count

Nulls are rarely random. Before imputing or dropping, ask whether missingness correlates with the thing you measure. Practical test: make a `is_missing` flag (1/0) and compare the rest of the row against it — t-test continuous fields, chi-square categoricals. If high-value customers are the ones with null income, dropping them biases every aggregate. Little's MCAR test is one signal, not proof; you can never confirm "not random" without the missing values themselves, so lean on domain knowledge. The cheapest near-miss: a `LEFT JOIN` producing nulls that you then `AVG` over — silently treats "no match" as a real low value or excludes it inconsistently.

## Provenance and units: the bugs that arrive without a code change

- **Schema/filter drift.** A source column that was INTEGER is now VARCHAR, or an upstream `WHERE` quietly narrowed — ingestion succeeds, values truncate or null. Pin and assert the row count and column types you expect; a 20% row-count swing between refreshes is a stop signal, not noise.
- **Late-arriving / backfilled rows** mean "today's" extract of last month keeps changing. Snapshot the as-of date you pulled, or recent periods will silently disagree across runs.
- **Timezones.** Normalize everything to UTC at ingest; convert to local only at the display edge. Local timestamps crossing a DST boundary produce duplicate or missing hours and mis-bucket daily/weekly counts.
- **Units and definitions.** Currency, cents-vs-dollars, and metric definitions ("revenue", "active user") differ by source team and drift over time with no error. When two sources should agree and don't, reconcile to the row before averaging the discrepancy away — the gap usually names the bug.

Go deeper: [SQL joins & duplicate rows — fix without hiding the problem](https://sqlpad.io/tutorial/sql-joins-duplicate-rows-how-to-fix-them/) · [The Analysis Factor — diagnosing the missing-data mechanism](https://www.theanalysisfactor.com/missing-data-mechanism/)
