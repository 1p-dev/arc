---
created: 2026-05-06
updated: 2026-09-30
---
# Flowdown Acceptance Hardening

Flowdown compilation is the boundary between LLM reasoning and deterministic software. Production acceptance must run the generated artifact in a real non-destructive smoke path before saving an accepted build.

## Lessons

- Mock-only tests are not enough. A compile once accepted an artifact that used the wrong Flowdown CLI shape and only failed at runtime.
- Acceptance should dry-run side-effecting runtime tools during smoke, especially operator and channel sends.
- Accepted builds should register compiled trigger subscriptions automatically.
- `compilation-notes.md` belongs beside the flow source so future recompiles reuse contracts, test decisions, and pitfalls.
- Final operator delivery belongs to the coordinator or originating main chat, not to a worker calling notify just because a build was accepted.

## Direction After V3

Acceptance fixture controls `FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_JSON` and `FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES` are gateway-only artifact metadata, consumed from the snapshot by ask/agent handlers. `GATEWAY_ONLY_ARTIFACT_ENV` strips them before child env construction, including vault-native profiles; widening child SAFE_ARTIFACT_ENV would give the wrong owner those controls. Legacy-compatible-only tests cannot prove this boundary.

Fixture delivery uses the ask's lifetime and retained pre-wait outcomes, not a guessed five-second parent-start limit. Failed smoke attempts stop a surviving artifact run; successful attempts retain it. Real-store/dispatcher tests cover multiple sweep ticks, delayed parent suspension and exactly-once replay, and the agent/flow cases were verified live on v0.3.275. Restart recovery of a settled ask without a registered wait and replacing fixture polling with immediate retained delivery remain open. See an internal note.

The short-lived heavy paperwork model with `runtimeCommandContracts` and multiple reports was replaced by the v3 smoke gate. Keep the principle: the platform must prove the accepted artifact can run non-destructively. Avoid reviving paperwork that can drift from real runtime behaviour.

## History

- 2026-05-06: Acceptance smoke, side-effect suppression, trigger registration, and compiler guidance were hardened after a real compile/run failure.
- 2026-05-11: Platform CLI boundary reinforced: integrations are artifact code unless they meet the narrow platform-tool criteria.
