---
date: 2026-11-17
kind: gotcha
tags: [tool-policy, rename, deny, migration, TOOL_CONFIG_VERSION, RENAMED_TOOL_ALIASES, TOOL_NAME_ALIASES, stale-name, run-list, arc-coding, renamed-skills]
topic: A tool rename widened a deny through the stored-policy migration; a halted run read "failed"; arc-coding named retired skills
---

# A retired tool name keeps denying the tool under its new name (2026-11-17)

Three fixes from the teammate merge pass (`.local/arc-build/teammate-merge-pass.md`, section 4 point 4 and risks 10, 14), landed ahead of 4.0.36.

## The deny a rename widened

- `migrateStoredToolConfig` (`runtime/src/agents/tools/registry/agent-tool-config.ts`) dropped any `RENAMED_TOOL_ALIASES` name from a stored `alsoAllow` and `deny` on every `TOOL_CONFIG_VERSION` bump. Its comment said the entry "matched no tool, so nothing is taken away". That was false for `judge`: `normalizeToolName` folded it to `decide`, so a stored `deny: ["judge"]` denied `decide` until the bump dropped it, and the worker template granted `decide` again.
- `host_site` was never in `TOOL_NAME_ALIASES`, so a deny of it stopped denying `hosting` on the day of the rename. Nothing folded it except the `tools_load` gate.
- The allowlist reader (`tools/policy/allowlist.ts`) and the group merge (`resolveTools`, `tools/policy/agent-groups.ts`) compared raw strings, so even `judge` was not read as `decide` there. Only the construction filter (`tool-policy-match.ts`) folded it.
- The test written first, `platform-tests/unit/retired-tool-name-keeps-policy.test.ts`, failed 17 of 20 cases on main (runner-3 log `runner-3-3544c70575-*`). Only the construction filter's judge, bash and apply-patch cases passed.

What holds now: a former spelling means the tool by its current name wherever a policy is read.

- `TOOL_NAME_ALIASES` (`runtime/src/agents/tool-policy-shared.ts`) spreads `RENAMED_TOOL_ALIASES`, so there is one owner of `judge -> decide` and `host_site` folds too. It is exported, and the test iterates both tables.
- `currentToolName` / `currentToolNames` fold a spelling but keep the `oc_` prefix, so the result compares with registered names. `resolveTools` folds operator overrides with it, and `allowlistFromConfig` folds allow and deny.
- The migration writes the live name in place, then dedupes and sorts.
- `agent.tools.staleName.remove` rewrites a retired spelling as the live name instead of deleting it. Deleting it from `deny` handed the tool back while the dialog said "removing it takes nothing away". The UI copy is unchanged and now true of the outcome.
- The alias tables are read by own key (`renamedToolName`, `aliasedToolName`). `TOOL_NAME_ALIASES["constructor"]` was `Object`, and `resolveTools` would have written that into `1p.json` (the review found it).

## Live state on dev-host, checked read-only

- `plugin-state.json` is at `toolConfigVersion` 25. The stored overrides are `pip` (worker) and `coder` (worker), and neither names a retired tool. None of the 33 `agents/*/agent.json` policies or `1p.json` names judge, host_site, bash or apply-patch. The fix changes no agent's effective tools there.
- The journal starts on 15 Nov 02:18, so the v22 -> v23 and v23 -> v24 migrations (13 and 14 Nov) cannot be checked for a dropped judge. The v24 -> v25 line says "dropped 0". A deny the migration already dropped cannot be recovered by any later build.

## A halted run read "failed"

`markSubagentRunTerminated` ends a halted run with outcome `error` and `endedReason: "subagent-killed"`. Both run lists printed "failed": the agent's `oc_subagents list` and the operator's `/subagents list` and `info`. They now print "stopped", the sessions list's and the journal's word. They had a copy each of the status phrasing; it is one function, `describeRunStatus` in `runtime/src/auto-reply/reply/subagents-utils.ts`. The review noted an older edge: a late lifecycle `phase:"error"` after the kill can overwrite `endedReason`, and then both this list and the sessions list read "failed" again.

## Retired skill names in shipped text

- `arc-coding` named `arc-hand-down` (six times), `arc-repository` and `arc-stopping`. `RENAMED_SKILLS` answers them only until 4.0.37 has shipped. They are now `arc-manager`, `arc-record` and `arc-recovery`, and its brake line says "Halt".
- Five prompts named older renames: `create-agent` (now `agent-router`) in the forge session directive and the `panel_command` description, and `sandboxed-agent` (now `agent-sandboxed`) in `agent_forge`'s `sandbox` parameter and two refusals.
- `renamed-skills.test.ts` now fails when any shipped skill (skills, skill-data, skills-agent, template packs) names a `RENAMED_SKILLS` key in backticks. A `# dev` frontmatter comment is exempt. The runtime's prompt strings have no such guard: scan `runtime/src` for the keys by hand after a skill rename.
