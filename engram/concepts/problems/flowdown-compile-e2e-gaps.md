---
created: 2026-05-15
updated: 2026-05-15
---
# Flowdown Compile E2E Gaps

Clean end-to-end compile probes exposed failure modes that unit tests and workaround-heavy sessions can hide.

## Failure Modes

- A direct worker spawn can bypass the managed job path and produce a build that passes smoke while ignoring the required artifact shape.
- A managed coordinator-to-worker spawn can fail if role kernels are not applied to the child session.
- `flow_build` must be visible through role-kernel composition, not by replacing a worker's full tool kernel with a one-tool override.
- Build acceptance must prove the artifact reaches the runtime path, not merely exits 0 in a self-contained smoke branch.
- Workers should start from templates and helpers. If they hand-roll WebSocket clients, absolute imports, or shell heredocs with large artifacts, the skill surface is not strong enough.

## Debugging Rule

Read prompt capture and worker session traces for ground truth. Config allowlists show outer permission only; the per-turn tier filter determines which schemas the model actually saw.

## Correct Build Surface

Workers should call the `flow_build` plugin tool directly once the role kernel includes it. Avoid ad hoc gateway WebSocket clients, direct SQLite build insertion, or `tools/invoke` HTTP fallbacks except as explicit emergency diagnostics.

## History

- 2026-05-15: Captured after clean compile probes revealed acceptance-gate, role-kernel, worker-procedure, and retry-behaviour gaps.
