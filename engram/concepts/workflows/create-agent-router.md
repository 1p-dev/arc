---
created: 2026-04-16
updated: 2026-04-19
---

# create-agent router skill

`plugin/skills-agent/main/create-agent/SKILL.md` -- router skill for main's
agent-creation flow. Force-hinted on main via
`ROLE_HINT_DEFAULTS.main = ["create-agent", ...]`.

## Purpose

Main used to hand off agent creation work inconsistently -- sometimes
to `sandboxed-agent`, sometimes to a worker, sometimes ad-hoc. The
router gives main a single first step for "I want to create an agent",
then dispatches to the right downstream skill.

## Dispatch

- **sandboxed-agent** -- customer-facing, prompt-injection risk, needs
  KNOWLEDGE/SUGGESTIONS model.
- **worker** (generic) -- internal worker in the standard group.
- **channel-connect** (`telegram-connect` / `whatsapp-connect` /
  `email-connect`) -- after an agent exists, wire it to a channel.
- **tool-author** -- main authoring a dynamic tool for a sandboxed
  agent to use.

## Step 1 decision tree

1. Ask: **test or production?** Default to test, prefix name with
   `test-` if test. Mixing up test/prod mid-build costs a rebuild.
2. Ask: **sandbox or internal?** Internal -> worker. Sandbox ->
   sandboxed-agent.
3. Secrets: **don't collect vault tokens early**. Resolve on receipt
   and persist via `tool_secret_set` for anything that outlives a
   single turn, or accept the 15-min owner window (see
   `vault.ttlForAgent`).
4. After CLI recreate, **verify the openclaw.json entry round-tripped
   the plugin metadata**. The CLI preserves plugin-set fields on
   recreate but the plugin should still verify via SSH after any
   sandbox agent create.

## Post-mortem lessons baked in

The skill incorporates the three biggest lessons from the first live
sandbox build's post-mortem:

- Verify after CLI recreate (metadata preservation).
- Don't collect vault tokens early (TTL window).
- Ask test-vs-prod upfront (Step 1 rule).

See an internal note.

## Force-loading

Discoverable via `skills_load`. Force-hinted on main via
`ROLE_HINT_DEFAULTS.main`. Not force-loaded (respects the "no
unilateral additions to main's force-load stack" rule) -- main sees
the name in hints, loads on demand.

## Step 1.5 -- skill-fit pass (added 2026-04-19)

Between Step 1 (test-vs-prod / sandbox-vs-internal) and Step 2 (routing
/ identity / channels / tools), the router now requires a skill-fit
pass before commit. Pass applies to both pure-conversation
`agent_create` and forge's `forge.commit_request`.

### The three skill tiers (taught in the skill body)

| Tier | Delivery | When to add |
|------|----------|-------------|
| **force-loaded** | Full SKILL.md body every turn | Reserve for kernel (nano-*, sandbox-agent-core, etc.). Default "don't add." |
| **hinted** | Name + description in prompt; body loads via `skills_load` | **Most additions land here.** Visible to the LLM, cheap, discoverable body. |
| **discoverable** | Found via `context_search` / `skills_search` | The baseline; no prompt-prompt cost. |

### The eight role defaults

If the operator's request maps cleanly to a role with a curated
`ROLE_HINT_DEFAULTS` entry, the defaults cover it -- don't propose
extras. The eight: `main`, `coordinator`, `general`, `coder`, `writer`,
`researcher`, `designer`, `sysadmin`.

### The pass itself (novel role or stated extras)

For a novel role (e.g. "data analyst") or explicit extras ("a coder
who also knows Kubernetes"):

1. Run `context_search({ query: "skill for <capability>", query2: "<role> <capability>" })`.
2. Pick 2-4 additive hints with brief rationale.
3. Surface the list in chat -- rationale per skill -- and wait for operator nod.
4. Commit.

Sandbox caveat: a sandboxed agent's hint DEFAULT is `[]`, so a pass there
normally targets dynamic tools or the force-loaded kernel rather than
hints. It is a default, not a jail: `getEffectiveSkillsConfig` only
empties the default for a sandboxed agent, and an explicit
`skills.hinted` written into that agent's prompt-config still renders
into its prompt. Only the DISCOVERABLE tier is jailed -- a sandboxed
agent sees its own workspace skills and never the global catalogue.
So do not write a hint list onto a customer-facing agent expecting it
to be ignored.

### Anti-patterns the skill calls out

- Force-loading a hint "for reliability" (nope -- use hinted).
- Copying main's hinted list onto a new role (role defaults exist for a reason).
- Skipping the pass for novel roles.

### Forge rule (revised)

Previous rule: "Never ask about skills for a pack-seeded draft."

New rule: "Pack defaults are a baseline, not a ceiling -- run the
skill-fit pass before commit; defer to the forge skill's
`universal-skills-manager` section for unreleased skills."

### Pure-conversation checklist

Grew from 3 items (purpose / audience / channel) to 4 (added: skill-fit pass).

### Step 2B reminder

`agent_create(skills: [...])` lands as **force-loaded** (writes to
`openclaw.json` `agents.list[i].skills`). For hinted-tier additions
beyond role defaults, today the operator must use Agent Detail > Skills
tab. See [no main-facing hint setter](../problems/no-hint-setter-tool.md).

## History

- 2026-04-16: Initial router (test-vs-prod, sandbox-vs-internal, dispatch).
- 2026-04-19: Added Step 1.5 skill-fit pass, three-tier teaching,
  revised forge rule, checklist grew to 4 items. Fix lives in commit
  `125a304`.
