---
created: 2026-03-15
updated: 2026-07-01
---

# Markdown-Based Update Delivery System

Pushes changes to agents via `before_prompt_build` injection, with DB tracking to survive redeploys.

## How it works

Markdown files in `plugin/updates/system/` (main agent only) and `plugin/updates/agent/` (all agents) are scanned on startup. Each file is checked against the `applied_updates` DB table. Unapplied updates are injected into agent sessions on the first turn.

- Emergency updates (filename contains "emergency") run first.
- Completed updates move to a `completed/` subfolder with a timestamp prefix.

## Consolidated Release Notes

For operator-facing update prep, analyse the full change set before drafting.
Give the operator a plain-language preview, ask for one go-ahead, then make the
final update and report "done". Keep implementation jargon and exhaustive
commit archaeology in the internal report, not the operator-facing message.

Version `0.3.53` is the reference pass: it consolidated skills/prose cleanup,
memory reconciliation, Fold verification, no-Fold move-to-home attachment,
legacy Forge template reforge, and empty-agent cleanup into one operator-ready
update instead of a drip of partial notes.

## Key files

- `plugin/src/updates.ts` -- scanning and injection logic
- `runtime/src/player-one-db/orchestration-schema.ts` -- `applied_updates` table
- `plugin/index.ts` -- init + `before_prompt_build` hook registration

## History

- 2026-03-15: Created for markdown-based system and agent update injection.
- 2026-07-01: Added the consolidated update workflow from the `0.3.53` pass:
  analyse first, preview plainly, get one go-ahead, then deliver.
