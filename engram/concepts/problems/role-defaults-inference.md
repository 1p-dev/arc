---
created: 2026-05-11
updated: 2026-08-08
---
# Role Defaults Need Inference

Default force-loaded and hinted tools or skills must resolve by role, not just raw agent id. Tables such as `ROLE_TOOL_FORCE_DEFAULTS` are keyed by role names like `main`, `coordinator`, and `worker`; Forge-named agents can have arbitrary ids.

## Failure Shape

A worker with the correct persistent allow list still lost task lifecycle tools in the per-turn visibility filter because `getDefaultForceLoadedTools(agentId)` looked up `ROLE_TOOL_FORCE_DEFAULTS[agentId]` and fell through to the generic default.

At the time, the fix was to carry `task_claim`, `task_complete`, `task_fail`, `task_submit_plan`, `task_attach`, `task_log`, and `session_digest` in the worker role kernel. **Superseded:** the current `WORKER_TOOL_KERNEL` (`runtime/src/agents/prompt-config/config.ts`) is only `[...TOOLS_DISCOVERY_KERNEL, "read", "edit", "exec"]` -- the task-lifecycle tools are deliberately deferred to `tools_load` (the `ROLE_TOOL_FORCE_DEFAULTS` comment beside it states this explicitly). The enduring lesson is the resolution-order rule below, not the specific kernel contents.

## Rule

Resolution order should be:

1. Direct agent-id override, if present.
2. `inferPromptConfigRoleHint({ agentId })`.
3. Generic fallback.

Apply the same shape to tool defaults and skill defaults.

Per-agent `tools.forceLoaded` is a replacement, not an augmentation. If a built-in agent needs one extra tool, add an agent-id entry to `ROLE_TOOL_FORCE_DEFAULTS` that composes the role kernel plus the extra tool. Do not set an on-disk per-agent `tools.forceLoaded` list unless replacing the whole kernel is intentional.

## `tools_manage` mutations preserve role defaults (2026-08-03)

The same replacement trap bit the runtime `tools_manage` tool (`plugin/src/tools/tools-manage.ts`). An empty persisted `forceLoaded`/`hinted` list is a fallback sentinel meaning "use role defaults", so mutating an empty list directly turned one additive `force` call into a full replacement of the role kernel with that single tool.

Fix: before the first `force`, `hint`, or `remove` mutation the tool materialises the effective role defaults for whichever list is empty, via `getDefaultForceLoadedTools(agentId)` and `getDefaultHintedTools(agentId)`, then applies the mutation on top. `force` adds to the force set and drops the name from hints; `hint` does the inverse; `remove` drops from both.

- Each empty list is materialised **independently**, because `getEffectiveToolsConfig` applies the force-loaded and hinted fallbacks independently. This keeps the effective surface intact when one list is explicit and the other still relies on its fallback.
- Existing non-empty lists stay explicit overrides and are mutated without reintroducing defaults.
- `reset` writes empty arrays for both lists, returning the agent to role defaults from the next session. The tool short-circuits with "Already on role defaults" when both lists are already empty.
- The current config is seeded from `readPromptConfig(ws) ?? getDefaultConfig(inferPromptConfigRoleHint({ agentId }))`, so a never-configured agent still starts from its role hint.

Regression coverage lives in `tests/unit/tools-manage.test.ts` (3 tests): forcing `web_search` on a default `main` agent retains `tools_search` and `tools_load`; a pre-existing explicit force list (`["read"]`) stays explicit; and removing a role-default tool then `reset` restores defaults. Verified 2026-08-03 with `npm --prefix tests run test:unit -- tools-manage.test.ts` (3 pass) and `tsgo -p plugin/tsconfig.json` (clean). Full detail in an internal note log ("tools manage additive role default fix").

**Rollout gap:** the fix only prevents *new* narrow overrides. It does not rewrite agents that already carry a one-tool explicit override, so affected workspaces still need a supported `tools_manage(action="reset")` or a backed-up, scoped prompt-config repair.

## History

- 2026-05-11: Tool defaults fixed with role inference and worker kernel expanded. Skill defaults have the same latent shape and should be checked.
- 2026-05-15: Flowdown compiler needed `flow_build` added by kernel composition; a one-tool force-loaded override produced a degenerate worker with no lifecycle or workspace tools.
- 2026-08-03: The runtime `tools_manage` tool now materialises role defaults before the first `force`/`hint`/`remove` mutation, so an additive change no longer collapses the role kernel to a single tool. Each empty list materialises independently; `reset` still clears both. Verified with the 3-test `tools-manage.test.ts` suite and a clean `tsgo` pass. Does not retroactively repair agents with existing narrow overrides.
