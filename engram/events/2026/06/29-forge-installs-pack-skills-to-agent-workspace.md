# Forge now installs pack skills into the agent's OWN workspace (Parts 1+2 finished) (2026-06-29)

Completes the half-built forge→workspace migration. Fold into:
an internal plan
(now corrected) and the skills-resolution concept docs
([engram/concepts/decisions/skills-runtime-injection.md](../../../concepts/decisions/skills-runtime-injection.md),
[engram/concepts/workflows/skill-and-tool-surface-management.md](../../../concepts/workflows/skill-and-tool-surface-management.md)).

## The gap we closed

The 0.3.37 migration README claimed all three parts shipped. Only **Part 3 (the
boot sweep `sweepForgedSkillsToWorkspaces`)** and **Part 1's custom-skills
candidate** actually landed. The two halves that point a NEW agent at its own
workspace did **not**:
- the forge install kept writing pack skills to the **shared global**
  `~/.openclaw/skills/` (`rpc/agent-management.ts`; the `03d61244` index.ts
  modularisation carried the global path forward), and
- the force-load resolver `resolveSkillVisibility` (`skills-visibility.ts`) never
  gained a **workspace** candidate — it read role → custom → global only.

Net effect of the old state: pack skills were a **single shared global copy**
per slug (seed-once install), so multiple agents pointed at the same files. The
real bite was NOTES.md: `resolveSkill`/`save_memory` are workspace-first, but with
no workspace copy they fell through to the shared global copy, so per-agent skill
notes co-mingled across agents.

## What changed (4 files, typecheck + build clean, adversarially reviewed)

- **Part 2** — `rpc/agent-management.ts`: forge install target is now
  `<workspace>/skills/` (+ `fs.mkdir`), `workspaceDir` already in scope from
  `parsed.workspace`. Loop iterates `mergedSkills = forceLoaded ∪ hinted`
  (post-purge: hinted-only), seed-once + name-normalisation unchanged.
- **Part 1** — `skills-visibility.ts`: `resolveSkillVisibility` + `readSkillContent`
  read `<workspace>/skills/` **first**, falling through to role → custom → global
  (so EXISTING agents with global skills still resolve — no drop). The **hinted
  palette** now merges the agent's workspace skills (newly-exported
  `discoverWorkspaceSkills`) so a workspace-only hint no longer renders blank.
- `hooks/prompt-builder.ts`: threads `workspaceDir` into both.
- **Perf**: `discoverWorkspaceSkills` runs every prompt build, so added a
  stat-validated `workspaceSkillsCache` (keyed by workspaceDir, validated on
  `<workspace>/skills/` mtime+size). Common case (no skills dir, e.g. non-forged
  agents) is one `fs.stat` that ENOENTs; forged agents only re-scan when their
  skills dir changes. This was the one real finding from the adversarial review —
  everything else (a "sweep double-homes global" + "directive hardcoded paths"
  flag) was verified a false positive (sweep code is pre-existing/out-of-diff;
  the directives reference bundled skills that never live in a workspace).

## Decisions

- **New forges only; do NOT migrate old tenants.** Part 2 runs only at
  forge-commit; Part 1 falls through to global for existing agents. The boot
  sweep (which *does* re-home old agents) was left untouched — it is marker-guarded,
  one-time, and already ran on live hosts (dev-host). Operator: "old tenants can be left alone."
- **NOTES.md needed no code change** but is the real payoff: because pack skills now
  live in the agent's own workspace, `save_memory`/`skills_load` (both workspace-first)
  accumulate and read NOTES.md **per-agent** — the "an agent is its accumulated
  experience" principle now actually holds for pack skills.
- **Still deferred:** the `rpc/skills.ts` `skills.content` RPC (UI skill *preview*
  modal) is not workspace-aware — preview only, no prompt/runtime impact.

## Verification status

Typecheck (Player One tsc on plugin tsconfig) + `npm run build` clean. Live dev-host
verification pending via **remote-build deploy** (`deploy-remote.sh dev-host plugin`),
which builds `origin/<ref>` on the host — so this must be committed + pushed first.
(The build-local `deploy-plugin-dev-host.sh` timed out at 4 min — the known
ship-then-die-before-restart gotcha; avoid it for this.)
