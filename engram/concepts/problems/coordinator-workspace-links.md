---
created: 2026-04-02
updated: 2026-04-02
---

# Coordinator Workspace Link Enforcement

Coordinators were presenting job deliverables as plain text file names instead of clickable `workspace://` links. Investigated via job `755559b8` coordinator transcript.

## Problem

Two coordinator sessions existed for the job:
- Session `105340a0` (first): completed the job but announced with zero workspace links -- just plain text like "Both deliverables updated..."
- Session `6dc2830b` (resumed): used workspace links only after the operator explicitly asked for them.

The `job-coordinator` skill already had workspace link instructions (lines 162-167 in SKILL.md) and the skill is force-loaded (`always: true`). The coordinator simply ignored them.

## Root cause

The slim coordinator system prompt (`coordinator-system.md`) said "See the skill" for delivery details, which was too soft. The coordinator treated it as optional guidance rather than a mandatory requirement.

## Fix -- three-point reinforcement

Workspace link instructions now appear at every stage the coordinator touches:

1. **coordinator-system.md** -- Step 5 expanded to explicit 3-step sequence: verify, run_complete, present deliverables with workspace links. Added "File References" section: "Every file reference in every message MUST be a workspace link. Before sending any message, check for bare file names and convert them."

2. **workspace-files.ts** -- `workspace_write_file` tool hint strengthened: now leads with "ALWAYS use the workspaceLink" and ends with "check for bare file names".

3. **run-complete.ts** -- `run_complete` tool return now includes a hint nudging the coordinator to present deliverables with workspace links immediately after completing a run.

## Architecture context

The coordinator system prompt was slimmed (from ~400 lines to ~70 lines) and delegates to the `job-coordinator` skill (force-loaded via `always: true` frontmatter) for detailed guidance. The slim prompt covers the step-by-step workflow; the skill covers the how. This means critical requirements must be reinforced in the slim prompt, not just the skill.

## Lesson

When an LLM ignores instructions from a force-loaded skill, reinforce the critical parts at every interaction point: system prompt, tool return hints, and tool descriptions. Skills are detailed reference material; critical requirements need redundant placement where the LLM cannot miss them.

## Related

- [Coordinator-owned task lifecycle](../decisions/coordinator-lifecycle.md) -- the coordinator workflow that should produce workspace links
- an internal note -- workspace link format and tools
