---
created: 2026-03-04
updated: 2026-10-19
---

# Agent Capability Matching

Strengths-based agent selection for coordinator routing. The coordinator LLM reads each agent's strengths description and picks the best match for each task.

## Architecture

- **`runtime/src/agents/registry/builtin-profiles.ts`**: the `AgentProfile` type (agentId, name, domain, role, capabilities, strengths, antiPatterns, preloadSkills) and `BUILTIN_PROFILES`, the defaults a fresh install ships with.
- **`runtime/src/agents/registry/profiles.ts`**: composes each agent's `profile.json` over those defaults for agents the registration authority admits, and `buildAgentSelectionBlock()` outputs `**agentId** (name): strengths` per worker agent. Plugin code reaches both through `player-one/plugin-sdk/player-one-agents`.
- **Coordinator prompt**: reads strengths text to select agents. No capability tag matching or anti-pattern checking -- the LLM reasons from natural language.
- **`job_status` tool**: response includes `availableAgents` array with profiles.
- **`agent_create` tool**: accepts `strengths` and `domain`; capabilities/antiPatterns are auto-generated (not user-facing).

## Profile Persistence (2026-03-11)

Profiles are persisted as `profile.json` files in `~/.openclaw/agents/<id>/`. Disk is the single source of truth.

**Startup flow** (independent IIFE in `plugin/index.ts`, not chained on `ensureCoreAgents`):
1. Load all `profile.json` files from disk
2. Seed builtins that have no `profile.json` yet (first-run migration)
3. Seed config-only agents that have no `profile.json` yet (domain derived from skills)
4. Register all in memory
5. Apply model overrides from `openclaw.json` (runtime only)
6. Resolve `profilesReady` promise (gates `agents.profiles` RPC)

**Key design**: profile hydration runs independently of `ensureCoreAgents` because that function writes config which triggers a gateway restart, killing the process before hydration completes. The `profilesReady` promise ensures the `agents.profiles` RPC waits for hydration.

## Simplification History (2026-03-11)

Removed capabilities/antiPatterns from user-facing surfaces:
- **Coordinator selection block**: was `Capabilities: ...` + `Avoid for: ...`, now just `agentId (name): strengths`
- **Coordinator system prompt**: was 5 rules including tag matching, now "read strengths, pick best match"
- **UI**: removed capability badges from Agents list, Index page, Agent Detail header
- **Profile editor**: was domain dropdown + strengths textarea + capabilities tag editor + anti-patterns tag editor; now just strengths textarea inside Skills tab
- **`agent_create` schema**: removed `capabilities` and `antiPatterns` parameters
- **Profile tab**: removed entirely; strengths editing merged into Skills tab

Capabilities and antiPatterns still exist in the `AgentProfile` type and `BUILTIN_PROFILES` data (for internal use / backward compat), but are not surfaced to users or the coordinator.

## Named agents are enforced at the claim (2026-10-01, #641)

The coordinator LLM still picks from strengths text, but the runtime now holds it to two rules. A customer job whose brief split the work between two named specialists had all three tasks assigned to `general`, with no roster check and no record of why. The `job-coordinator` skill already said "check the live roster" and "default to `general` only when no specialist is a clear match", and nothing in the runtime held the coordinator to it.

- **One owner.** `runtime/src/jobs/model/task-assignment.ts`, called from `claimTaskInternal` (`runtime/src/agents/tools/jobs/task-claim.ts`), the one path every assignment takes (`task_spawn_worker`, `task_claim`, a worker's own claim).
- **Named agents are required.** A job names agents when `job_create` was given them as `members` (stored with `named: true`; members a claim auto-registers never carry it, so a job's first assignment cannot become the rule) or when roster agent ids appear whole in the job's title or brief or in the task's title or text. The roster is the job's Project members of role `worker` with a local resource principal, excluding `main`, the job's coordinator and `general`. A claim to any other agent is refused with `assignment_reason_required` unless it carries `assignmentReason` (optional on `task_spawn_worker` and `task_claim`, trimmed, capped at 500 characters, non-strings ignored). The refusal happens before the claim, the team-member write and the spawn.
- **A specialist for the domain is flagged, not required.** When `general` is given `taskType: "coding"` or `"research"` and the roster holds an agent whose declared `domain` is that work (coding: code, coding, engineering, frontend, backend, mobile; research: research), the claim goes ahead and is flagged with those specialists. A brief that names nobody keeps the coordinator's judgement.
- **The note is recorded.** `tasks.assignment` is a JSON TEXT column (`{ reason?, namedAgents?, matchingSpecialists? }`, added by `migrateAddColumn`). `claimTaskConditional` writes it on every claim (NULL when none), `rollbackClaim` clears it, and `rowToTask` reads it only while the task has an assignee, so paths that hand a task back need no change. `job_status`'s task board carries it, the task view shows it (`ui/src/components/TaskAssignmentNote.tsx`) and the board card shows a flag icon. The `task-claimed` log line adds `namedAgents`, `matchingSpecialists` and `reasonGiven`, never the reason's text.
- **Prompts say the same.** Rule 5 of the coordinator's Agent Selection Rules (pinned in `platform-tests/unit/agent-profile-composition.test.ts`), the `job-coordinator` skill's Agent selection section, and `work-router`, which tells the creating agent to write each operator-named agent's id in the brief.
- **Limits.** Matching is on identifiers, not prose: an id inside a longer token (`seo-writers`) does not count, and an agent outside the job's Project is never matched, so a task description cannot probe another Project's roster. A single-word id that is also an ordinary word (`writer`, `support`) matches when it appears in a brief, at the cost of one `assignmentReason`. A brief that names agents by display name is not detected; the domain flag is the fallback, and it is a small table in `task-assignment.ts` over free-text `domain` values (the packs use about forty), so it misses specialists whose domain is spelled differently.

Tests: `platform-tests/unit/job-named-agent-assignment.test.ts`, `runtime/src/jobs/model/task-assignment.test.ts`, `ui/src/components/TaskAssignmentNote.test.tsx` and the `tool-schemas-catalogue` snapshot for the two schema additions. Chronology: an internal note.

## Key Decisions

- **LLM decides from strengths text.** No structured tag matching. The coordinator is an LLM -- it reasons from natural language better than tags. The runtime constrains the result only at the claim (above).
- **Domain is mainly provisioning data.** Used for workspace template interpolation (`{{domain}}`), default skill assignment (`job-worker-${domain}`), and avatar selection, and, since 2026-10-01, for the claim-time specialist flag. Not shown in UI or coordinator prompt.
- **Every agent is first-class.** Builtins, user-created, and config-only agents all persist as `profile.json`. No second-class in-memory-only profiles.
- **Anti-patterns are implicit.** Users can write "avoid visual design tasks" in strengths if needed.

## Tests

`tests/agent/agent-selection.test.ts` -- 4 LLM agent tests: code task selects coder, research task selects researcher, writing task avoids designer, prompt contains structured profiles.
