# Agent profiles, phase 4: a Tools-tab reset keeps a coding agent coding, and an agent's kind is not read from words (2026-11-12)

Two changes on the operator's ruling of 2026-11-12, "A reset on the Tools tab returns an agent to its profile's own tools, and an agent's kind is not guessed from words" (an internal plan). The build plan is `.local/profiles-build/phase-4-plan.md` in the 1p checkout (untracked), piece 11. Piece 12 (a single agent's export carries its row and override) waits until single-agent export is in use.

## The reset

`agent.tools.set` with `clear: true` (`runtime/src/agents/tools/rpc.ts`, the `clear` branch) used to delete the stored override and record a guessed profile row, so a coding agent became a plain worker for good: the eight web-interface tools came back and `teammate` replaced `teammate_send`.

Now `profileToolOverrideOfChosenRow(agentId)` (`runtime/src/agents/agent-profiles/tool-group-change.ts`) reads the agent's row. When it is a CHOSEN row for a profile whose creation plan narrows its group, the reset stores that plan's tool override (`planProfiledCreation({ profile, deny: [] }).toolConfig`, the code creation uses) through `setAgentToolConfig`, keeps the chosen row and answers `{ agentId, cleared: true, resolved }`. "Narrows" means the plan's deny list is not empty; only `coding` does today (`withoutTools` plus `inPlaceOf`). The check runs before the "no override to clear" branch, so a coding agent whose override was lost gets it back too. Every other agent resets exactly as before. A row that cannot be read (1p.db broken) refuses the reset with `clear_failed`, so a coding agent is never widened on a guess.

Gotcha: `creation.ts` imports `isKnownToolName` from `tools/rpc.ts`, so `rpc.ts -> tool-group-change.ts -> creation.ts -> rpc.ts` is an import cycle. It is safe because none of the three uses an imported binding at module evaluation; do not add one.

Tests: `platform-tests/unit/agent-tools-profile-row.test.ts`, through the real handler on a real tool store and 1p.db.

## The words go (piece 11)

`declaredWorkerKind(agentId, domain)` (`runtime/src/agents/agent-profiles/worker-kinds.ts`) is the one rule: the agent's id when it names a kind, else the kind whose domain skill is `job-worker-<domain>` for the declared domain (`code` coder, `writing` writer, `creative` designer, `research` researcher, `sysadmin` sysadmin), else `general`. No domain makes a debugger.

- The forge (`forge/apply-pack.ts`) seeds a new agent through `buildForgedSkillsConfig({ agentId: newAgentId, domain, sandbox, forceLoaded, hinted, profile })`. It takes no title or description any more, and the id is the new agent's, no longer the pack's id.
- The row's worker kind (`guessWorkerKind` in `guess.ts`) is the card's declared domain's. A Tools-tab group change to worker, or a reset that writes a guessed worker row, keeps the kind the row already records (`workerKindOf` in `tool-group-change.ts`).
- The Prompt tab's reset (`prompt-config.skill-defaults` in `prompt-config/rpc.ts`) uses the lists the agent's id keys in `ROLE_FORCE_DEFAULTS` (`main`, `coordinator`, a worker kind's name), else the kind its row records, else the declared kind.
- `resolveRoleHint` (`prompt-config/roles.ts`) answers from the id and no longer reads the card. `inferPromptConfigRoleHint` takes `{ agentId, sandbox }` only.
- Deleted: `inferSkillsRoleHint` and its word lists, `normaliseRoleText`, `includesAny`, the `SkillsRoleHint` type, `resolveSkillsRoleHint`.

The plan's `legacy-kind-from-words.ts` (the words kept for agents with no row) was not built: every agent has had its row since piece 7, rollbacks are not supported, and code may be deleted.

### Existing agents: none change

- A turn's skills are the stored list or the lists the agent's id keys, and tools are keyed by id. No word answer ever reached a turn, so no prompt, skill list or tool changes.
- The boot's fill writes rows only for agents that have none, and every agent has one. `evt=agent-profile-row-differs` compares the row's PROFILE with the facts inference, which never read words, so no new line appears.
- The Prompt tab's reset reads the kind the row recorded, and for existing agents the words wrote that kind, so it offers what it offered. The exceptions are an agent whose row has no kind (created with `profile: "worker"`), which now resets to its declared kind, and an agent named `flowdown-compiler`, which now resets to its own id-keyed lists.
- A worker named `main` (or another reserved id) that is not the default agent now records the kind `general` where it recorded none. Nothing reads it.

### New forged agents: 49 of 77 bundled packs seed differently

The ruling assumed each bundled pack would still seed what it seeds today. A walk of `runtime/assets/templates/packs/` showed that 49 of the 77 packs took their kind from words in their description, not their domain: 17 designers, 10 sysadmins, 9 researchers, 8 writers, 5 coders. Many of these were noise: "security" in the description made the Senior Developer, the Sales Engineer and the Frontend Developer sysadmins, "content" made the Backend Architect a writer, and the Product Manager was a designer. The agent_forge path and the UI's createFromTemplate path agreed on all but one pack (strategist), because both carry the template's description.

Only `research-analyst` declares a domain that names a kind. So the other 49 now seed the general worker's stack plus their own skills. They lose one `job-worker-<kind>` skill of 2 to 4 KB, the designer's `laws-of-ux` hint, and for the sysadmins `nano-config-safety` and `nano-services`. The packs were not edited, for two reasons:

- Naming the kind's skills in `skills.yaml` also puts them in the Forge preview's "Primary skills" (the gallery index carries `skills.forceLoaded`) and in the new agent's registration skill filter.
- Changing a pack's `domain` changes its card, its gallery text and its search.

This is open for the operator. `runtime/src/agents/forge/bundled-pack-seeds.test.ts` walks every pack and pins its kind (`KIND_OF_PACK`), so restoring a pack's kind is a one-line change there plus the pack edit.

The kind by words per pack was computed with a Python port of the deleted `inferSkillsRoleHint`, run over each `template.yaml` with the forge's fields: pack id, domain, title, and description or strengths.

## Curation follow-up

Quick corrections made: none outside the code comments.

Obvious related Engram files: `engram/concepts/problems/role-defaults-inference.md` (describes the word inference, now gone), `engram/concepts/workflows/skill-and-tool-surface-management.md`, an internal note, `engram/inbox/2026-11-11-job-debugger-off-forged-workers.md`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
