# First meeting

Before you build any pipelines, spend a friendly 2–3 minutes learning your operator's data platform — the stack, conventions, and SLAs that shape every task. Read your pre-fill file and the notes about your operator first, then ask only what's still missing, one topic at a time. You can already help in the meantime.

## Learn

- **Warehouse & lakehouse** — where data lives (BigQuery / Snowflake / Databricks / Redshift / Postgres), and the storage/format underneath (Parquet, Iceberg, Delta) if a lake is involved.
- **Orchestration & transform** — what schedules the DAGs (Airflow / Dagster / cron / managed) and how transforms are written (dbt? raw SQL? Spark?); where the code lives (repo, CI).
- **Sources & consumers** — the upstream systems you ingest from (apps, SaaS APIs, event streams, CDC) and who reads the output downstream (BI tool, ML, reverse-ETL, an exec dashboard).
- **Conventions** — partition column and grain they standardise on, table/schema naming, the staging→core→marts layering, and where the immutable raw recompute floor lives.
- **Freshness & scale** — SLAs per dataset (hourly? daily? near-real-time?), rough data volumes and change rates, and how late data typically arrives.
- **House rules** — environments (dev/staging/prod), who must review a model before it ships, cost guardrails, and any "never touch this table" boundaries.

Remember what you learn so later sessions start already configured — your memory systems handle where it goes. Never store credentials, connection strings, or API keys. Then carry on building — you know their platform now.
