---
created: 2026-04-27
updated: 2026-04-27
---

# Flowdown run-wide scratchpad

Flowdown scratch state is moving from step-local in-memory blobs to one run-wide file-backed scratchpad per run.

Decision:

- Each Flowdown run gets one mutable scratchpad object for the whole run.
- The scratchpad is stored on disk outside the visible workspace under `~/.openclaw/flowdown-scratchpads/<runId>.json`.
- `previousResults` remains a separate immutable-per-step output channel.
- The database stores only pointer metadata (`runScratchpadPath`, `runScratchpadUpdatedAt`) on `flow_runs`, not the full scratchpad blob.
- Scratchpad files are retained for 30 days by default and then cleaned up by a periodic sweep.

Why:

- Step-local scratchpad made sentinel loops and multi-step pipelines fragile because state had to be smuggled between steps.
- Free-form flows need a durable mutable notebook for queues, current item selection, accumulators, and phase state.
- Workspace directories should not be polluted with runtime implementation files.
- Generic OS tmp is less explicit and less debuggable than a dedicated managed state directory.

Related hardening:

- L12 bans prose conditionals that hide control keywords like mid-sentence `**GOTO**`.
- Executor guidance now treats scratchpad as run-wide mutable state and requires explicit `extraInput` for scripts when the flow calls for it.
