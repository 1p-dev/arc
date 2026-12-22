# The `compaction` tool takes flat fields, reads the nested shape models send, and brings its guide skill

**Date:** 2026-11-13. Plan: an internal plan, task 5.2, follow-up for 4.0.25. Follows `2026-11-13-compaction-tool-for-agents.md`.

## Why

- **Arc's live check (roll 35) found the tool unusable for a percent trigger.** `trigger` was a union-free `Type.Unknown` (it is `"full"` or `{ percent }` in the stored shape), and Haiku 5.5 and Sonnet 5.5 both sent `"trigger": "{\"percent\": 50}"`, a JSON string, five times between them. The tool refused each with the writer's message. `"full"` worked, and the same field inside `sessions_spawn`'s and `teammate`'s typed `compaction` object worked.
- **Frank wanted a skill that loads with the tool**, not one line in `config-agents`.

## What changed

- **One argument shape for the three tools** (`agents/tools/compaction-settings-args.ts`): `trigger` (only `"full"`, a one-value string enum), `triggerPercent`, `summaryTokens`, `summaryPercent`, `idleEnabled`, `idlePercent`. The `compaction` tool takes them at its top level; `teammate` start and `sessions_spawn` take them in their `compaction` object (`compactionSettingsParameter`). `readCompactionSettingsArgs` turns them into the stored shape's patch and checks it with `applyCompactionSettingsPatch`, so a bad value gets the writer's own message; both forms of one setting are refused ("not both"); a nested `summary` or `idle` key left unread is refused, never ignored. A plugin's `runtime.subagent.spawn` still takes the stored shape (typed code, not a model).
- **The forms models send are read before the schema check.** `normalizeCompactionSettingsArgs` is the `compaction` tool's `prepareArguments`, and `normalizeCompactionArgument` is `teammate`'s and `sessions_spawn`'s (for their `compaction` argument, JSON text of the whole object included). They move the nested shape (`trigger: { percent }`, `summary: { tokens | percent }`, `idle: { enabled, percent }`, `idle: true`), as objects or JSON text, onto the flat fields, and read a whole number sent as text (`"50"`, `"50%"`) and `"true"`/`"false"` as values. Anything else is left for the schema to refuse by name.
- **The guide.** `runtime/assets/skills/compaction-settings/SKILL.md` declares `metadata.player-one.guides: [compaction]`, so `tools_load` of the tool by name, or the hydrated search's pick of it, sends the skill whole beside it (`agents/skills/pairings/`: `links.ts`, `expand.ts`, `deliver.runtime.ts`). It is in `skills/`, not `skill-data/`, because only `skills/` is in the search judge's catalogue. It covers what each setting means, the read's fields, answering the operator from a read, when to change them, one call per setting, the next-run rule and the one notice, and reach. The tool's description names it. `config-agents` and `heal-models-providers` now point to the tool and the skill.

## What was not obvious

- **pi's argument conversion does nothing for our schemas.** `validateToolArguments` (pi-ai `utils/validation.js`) runs `Value.Convert` from the `typebox` 1.x package, which recognises a schema by its `~kind` property. Our schemas are `@sinclair/typebox`, marked by the `TypeBox.Kind` symbol, and that symbol also makes pi skip its JSON-schema coercion. So `"50"` for an integer field reaches the check unconverted and is refused. A tool that wants to take numbers sent as text converts them in its own `prepareArguments`.
- **A tool's own `prepareArguments` runs before the schema check.** `prepareCheckedToolArguments` (`agents/tools/tool-arguments.ts`) calls it, then canonicalises spellings, then refuses unknown parameters and schema failures as `invalid_argument`; the adapter (`pi-tool-definition-adapter.ts`) installs that as the tool's preparation. So a legacy or model-specific shape is translated there, and the schema stays what the provider is sent. A test that wants the real path calls `prepareCheckedToolArguments`, then `validateToolArguments`, then `execute`.
- **A guide is found by its front matter, checked at build.** `build-skills-index.mjs` refuses a guide for a tool with no judge summary (`TOOL_SUMMARIES`), a guide over 12,000 bytes, and two shipped guides for one tool.
- **The idle timer is not on main yet**, so the skill describes what the idle setting means and the read's reasons, not the timer's checks.

## Tests

`agents/tools/compaction-tool.test.ts` ("the forms models send": Arc's call word for word, the nested shape as objects and as JSON text, numbers and a switch as text, the typed fields, and refusals before the tool runs that name the field), `agents/skills/compaction-settings-guide.test.ts` (the links and their build checks, the only guide, its size, the catalogue gives it for the tool from the shipped skills, the description names it, and the skill search over every shipped skill and the tool search over the built-in tools rank them first for plain questions), and the updated `teammate-tool.test.ts` and `sessions-spawn-tool.test.ts`.

## Live check owed

On dev-host, a chat on Haiku and one on Sonnet: "set this chat to compact at 50%" gives `triggerPercent: 50` (or a nested form the preparation reads) and `stored: { trigger: { percent: 50 } }` on the first try. `tools_load({ tools: ["compaction"] })` returns the `compaction-settings` skill after the load's own result ("## Guide for compaction: the compaction-settings skill"). "What do you know about our compaction settings?" in a fresh chat: the agent reads them with the tool and answers in tokens and percents.
