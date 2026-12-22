---
created: 2026-04-19
updated: 2026-04-19
---

# No main-facing tool for PromptConfig.skills.hinted

Discovered 2026-04-19 whilst writing the create-agent router's
skill-fit pass. There is no main-facing tool for writing
`PromptConfig.skills.hinted`. The plugin exposes
`writePromptConfig(workspaceDir, config)` in
`runtime/src/agents/prompt-config/config.ts` at module level, but it is **not wrapped
in a tool**.

## What main can do today

| Action | Lands as |
|--------|----------|
| `agent_create({ domain: "coder" })` | Auto-applies `ROLE_HINT_DEFAULTS.coder` via PromptConfig read path. **Hinted**. |
| `agent_create({ skills: [...] })` | Writes `openclaw.json` `agents.list[i].skills`. **Force-loaded**, NOT hinted. |
| `site_admin update_agent({ updates: { skills: [...] } })` | Same field as above. Still **force-loaded**. |
| `forge.commit_request` with `skills.hinted` in draft | Auto-merges into agent allow-list + re-buckets via skills-visibility. **Hinted**. |

## What main cannot do today

Add a hinted-tier skill beyond the role default in **pure conversation**
(no forge, no UI). The router's skill-fit pass therefore ends with:
"ask the operator to add the hints via Agent Detail > Skills tab" --
which uses a gateway method to write PromptConfig.

## If this becomes a recurring need

The skeleton is already there. To fix:

1. Add a tool wrapper around
   `writePromptConfig(workspaceDir, config)` in
   `runtime/src/agents/prompt-config/config.ts`.
2. Register it on the gateway.
3. Expose to main via `ROLE_HINT_DEFAULTS.main` or a force-load,
   whichever fits the update pattern.

Forge's commit path already flows through the merge-and-rebucket
pipeline; any new tool should hit the same code path, not re-implement
it.

## Why it is a problem today

The create-agent router Step 1.5 tells main to propose 2-4 additive
hints after a `context_search`. Without a hint-setter tool, the last
step is a manual operator hand-off via the UI. Acceptable for now;
worth upgrading if operators start reporting it as friction.

## Related

- [create-agent router](../workflows/create-agent-router.md) -- the
  caller; its Step 1.5 is where the gap surfaces.
- [Prompt config system](../decisions/prompt-config-system.md) -- the
  storage + hook layer this tool would live next to.
