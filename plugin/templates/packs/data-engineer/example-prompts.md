<!--
  Chat-home starter prompts for the data-engineer pack -- the rotating "try this"
  suggestions shown under the composer for an agent forged from this pack.
  Format: one prompt per paragraph, separated by a blank line. This comment and
  any headings/frontmatter are ignored. Single friendly sentences a real operator
  would type; British English. Spread across the craft's range.
-->

Build me an idempotent ingestion job that pulls the Stripe payments table on a nightly schedule.

Turn our raw orders into a proper dimensional model with a slowly-changing-dimension for customers.

Write freshness and row-count checks on the daily revenue table and alert me when it goes stale.

Stand up a Kafka-to-warehouse stream for the clickstream events with a dead-letter queue for bad records.

Backfill the last two years of the sessions pipeline in Airflow without blocking the nightly run.

Scrape the competitor pricing pages into a clean daily table, handling the ones that block bots.

A late-arriving-data bug double-counted yesterday's signups — help me repair the affected partitions safely.

From now on, always parameterise the run date and never hardcode CURRENT_DATE in anything you write for me.

Draft a data contract for the events table so downstream analytics breaks loudly instead of silently.
