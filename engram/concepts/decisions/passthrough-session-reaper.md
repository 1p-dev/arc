---
created: 2026-03-19
updated: 2026-10-18
---
# Passthrough Session Reaper

> Historical: the March 2026 decision below. The reaper it describes was replaced; the current one is `runtime/src/sessions/passthrough-reaper.ts`, with 72-hour retention (six hours for untouched one-off API sessions) and a run every ten minutes. See an internal note and an internal note.

## Problem

Passthrough sessions were not being cleaned up reliably, leaving large numbers of orphan `.jsonl` transcripts (tens of thousands on dev-host).

An `agent_end`-based cleanup path was intended to delete passthrough sessions immediately, but it failed silently and was not self-healing.

## Decision

Use a periodic, file-based reaper to clean passthrough session state:

- Sweep interval: hourly (`setInterval` + `unref()` pattern)
- Retention: 12 hours
- Scope: only `~/.openclaw/agents/passthrough/sessions/`

### Mechanism

- Read `sessions.json`, delete expired entries.
- Build a referenced-set from remaining entries and delete orphan `.jsonl` transcripts not referenced by any session entry.

## Key gotcha

Player One stores `createdAt`/`updatedAt` as epoch milliseconds (numbers), not ISO strings. Cleanup code must handle both numeric and string timestamp forms.

