---
created: 2026-03-16
updated: 2026-10-19
---

# Unified Skills Management

Redesign of the skills management system to reduce prompt bloat and improve agent skill discovery. Three-phase plan documented in an internal plan.

## Phase 1: Search-based discovery (done)

### skills_search tool

Replaced the flat markdown catalogue (~500-800 tokens per session) with an in-memory search index built at startup. Agents describe what they need in natural language, get top matches with file paths. Zero tokens in the prompt until searched; ~100 tokens for results.

- Tool: `plugin/src/tools/skills-search.ts`
- RPC: `skills.search` registered in `plugin/index.ts`

### Search scoring

Snowball stemmer (`snowball-stemmers` npm package, 24 languages) replaced literal word-overlap matching (2026-03-31). "deploying", "deployed", "deploys", "deployment" all match "deploy". Pre-stemmed index entries for fast scoring. Prefix matching as secondary signal. Name matches get 2x bonus, tag matches get 1x. Normalised by query length.

### Workspace skill scanning (2026-03-31)

`searchSkills()` accepts an optional `workspaceDir` parameter. When provided, scans the workspace for SKILL.md files up to 2 levels deep. Workspace-local skills get a 1.15x relevance boost and are flagged `isWorkspaceLocal: true` / `source: "workspace"`. Global index skills are not duplicated. `searchSkills()` became async (was sync) because workspace scanning requires fs reads.

### Fallback guidance

Empty search results suggest: rephrase query, search Fold, check engram/memory.md, use universal-skills-manager. Teaches agents the escalation path rather than just saying "nothing found".

### Audience filtering removed

`audience: [main, coordinator, worker]` was stripped from all 62 SKILL.md files and from `skills-sync.ts`. The three per-role catalogues (skill-catalogue, skill-catalogue-coordinator, skill-catalogue-worker) replaced by a single catalogue that points to the skills_search tool. Relevance replaces role filtering.

### Tags field

`skills-sync.ts` now parses `tags: [keyword1, keyword2]` from SKILL.md frontmatter. Tags improve search relevance. No skills have tags yet (Phase 3 work).

## Phase 2: requiredSkills + workspace visibility (next)

- `requiredSkills` on AgentProfile, validated at startup
- Agent workspace skills visibility in UI

## Phase 3: Tags and UI (later)

- Tags in frontmatter for better search
- Tag filter chips in UI
- Used-by indicators

## 6 skill source directories

Player One loads skills from 6 directories with precedence:
1. workspace
2. project agents
3. personal agents
4. managed (~/.openclaw/skills/ -- what the plugin manages)
5. bundled
6. extra/plugin

The plugin's search index only covers managed-level skills. Agent workspace skills, ClawHub installs, etc. are invisible to it. Phase 2 addresses this by querying Player One's resolved skill set.

## skill-learning meta-skill (2026-03-31)

New skill at `plugin/skills/skill-learning/SKILL.md`, force-loaded for ALL agent roles (except passthrough) via `COMMON_FORCE` in `prompt-config.ts`. Teaches agents to recognise learning moments, offer to create skills, guide users through training, and learn from mistakes. Quality gate: only create skills for genuinely reusable multi-step patterns, not trivial preferences. Includes "training mode" and "from mistakes" workflow.

Force-loaded (not hinted) because it fundamentally changes agent behaviour -- agents should always be watching for skill-creation opportunities.

## Connection to Universal Skills Manager

The user connected this to the Universal Skills Manager skill (cross-tool skill installation from external registries like SkillsMP, SkillHub, ClawHub). Different layer but stacks with this work.

## Hinted-skills score boost (2026-04-19)

`searchSkills` gained an optional `hintedSkills?: Set<string>` param. When a match's name is in the set, score is multiplied by **1.10**. Smaller than the 1.15 workspace-local boost because hinted skills are already in the prompt -- the nudge only needs to settle near-ties, not vault a match over unrelated results.

New helper `resolveEffectiveHintedSkills(agentId, workspaceDir?)` in `prompt-config.ts`:
- with `workspaceDir` -> `getPromptConfigCached` + `getEffectiveSkillsConfig` (honours per-agent PromptConfig overrides)
- without -> `getDefaultHintedSkills(agentId)` (role defaults)
- returns `Set<string>`. It passes `isSandbox: false` unconditionally, so the sandbox
  branch of `getEffectiveSkillsConfig` never runs here: a sandboxed agent gets whatever
  `skills.hinted` its prompt-config holds, or its role default, exactly like any other
  agent. It is empty for most sandboxed agents only because their ids are absent from
  `ROLE_HINT_DEFAULTS` and the fallback is `[]`, not because the sandbox is applied

Three caller sites updated: `tools/context-search.ts` (resolves once per `handleSearch` call), `tools/skills-search.ts` and `tools/skills-load.ts` (both eager-resolve into `hintedSkillsPromise` at tool-factory time, awaited per invocation).

## Skill config entries and the boot sync (2026-10-03)

Core skills are meant to be disableable. `skills.update` "enables or disables an entry" (`docs/technical/runtime/skills.md`), `skill-router` routes "Enable/disable a skill" to `config-skills`, which teaches `skills.entries.<name>.enabled: false`, and the UI hides disabled skills on purpose. No decision makes core skills always-on.

The boot sync is `ensureSkillsEnabled` calling `applySkillsConfigMutations` (`runtime/src/agents/skills/sync.ts`), a `mutateConfigFile` writer labelled `skills-sync`. It used to override the operator: it set an explicit `enabled: false` on a core skill back to true at every boot, set a deferred skill the operator had enabled back to false, and wrote `{ enabled: true }` for every core skill and the catalogue that had no entry. The re-enable dates from the original plugin sync, whose job was making sure the orchestration skills were on.

The rule now: the sync writes `{ enabled: false }` only for a deferred skill, or `clawhub`, that has no entry; writes nothing for core skills or the catalogue, because a missing entry already means enabled (`shouldIncludeSkill` and `skills-status` refuse only `enabled === false`); and never changes an entry that exists. A boot with nothing to change writes nothing (same bytes, same mtime). Moving an existing skill from core to deferred therefore takes effect only where the config has no entry for it: tenants whose older syncs wrote `{ enabled: true }` keep it eligible, which with `maxSkillsInPrompt: 0` means it stays in the catalogue page and the slash menu. Tests: `runtime/src/agents/skills/sync.test.ts` ("the skill entries it writes into the config") and `platform-tests/unit/skills-sync-config-mutations.test.ts`. How this writer collides with request-driven writes: [[config-write-transaction]]. Chronology: an internal note.

## History

- 2026-03-16: Phase 1 completed -- skills_search tool, audience removal, single catalogue, tags field
- 2026-03-26: Native skills prompt suppression added (`maxSkillsInPrompt: 0`); Player One's native injection now fully disabled
- 2026-03-31: Snowball stemmer replaced literal word-overlap matching; workspace skill scanning added; fallback guidance for empty results; skill-learning meta-skill force-loaded via COMMON_FORCE
- 2026-04-19: Hinted-skills 1.10x score boost; `resolveEffectiveHintedSkills` helper in prompt-config; three caller sites updated (context-search, skills-search, skills-load)
