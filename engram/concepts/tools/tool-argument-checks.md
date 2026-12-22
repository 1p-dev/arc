---
created: 2026-10-01
updated: 2026-11-17
---

# Central tool argument checks

Every model tool call is checked in one place before the tool runs. A parameter a tool does not declare is refused, and another spelling of a declared one is read as that one. The code is `runtime/src/agents/tools/tool-arguments.ts`, wired as every tool's `prepareArguments` in `toToolDefinitions` (`runtime/src/agents/pi-tool-definition-adapter.ts`).

## What the check does, in order

- Vault and connection refs written under a pre-rename provider (`easy`, `openclaw`) are read as `player-one` first (`normalizeLegacyRefsDeep`), for every tool, because a model copies old names out of user text such as a task, a workspace skill or a note and the schema check would refuse the call. A provider that was never ours is still refused. See [legacy names](../decisions/legacy-names-read-old-write-new.md).
- The tool's own preparation runs next, so an alias the tool maps (such as `file_path`, or pi's legacy edit shape) is never refused.
- A top-level key that differs from a declared parameter only in case and separators is renamed to the declared one (`workspace_id` becomes `workspaceId`). The `common.ts` helpers had long accepted a camelCase parameter's snake_case spelling (`readSnakeCaseParamRaw`), but only for tools that read through them. A tool that did not wrote into the project's default Workspace when a model sent `workspace_id`.
- Any other undeclared top-level key is refused, naming the nearest declared parameter or listing what the tool takes. A nested `settings` object on `memory_system_settings_set` used to answer "Updated" and change nothing.
- A value a model sent as text is read as the type its field declares, at any depth (`runtime/src/agents/tools/tool-argument-coercion.ts`, since 2026-11-13): a decimal number for a number or integer field (an integer field only a whole, exactly held one, so `"1.5"` is refused), `"true"` or `"false"` in any case for a boolean, JSON text of an object or array for an object or array field. A value that already has a type the field takes is left alone, and a union is read only when the value fits no branch as sent and every branch that fits after reading agrees. pi-ai's own conversion skips @sinclair/typebox schemas, which all of ours are, so before this `limit: "5"` was refused. See an internal note.
- Free-form schemas are left alone: `additionalProperties` true or a schema, `patternProperties`, no `properties`, or a union branch like those. Only the top level is checked.
- Then the runner's own schema check (`validateToolArguments` from pi-ai) runs on the call, so its failures are coded too.
- When it refuses, each value outside its field's list gets a line naming the values the field takes, read from the tool's schema at that value's path (`runtime/src/agents/tools/tool-argument-enums.ts`, since 2026-11-17): `action takes "set", "cancel" or "list", not "add".` The runner itself says only "must be equal to one of the allowed values". At most eight lines; the runner's words are never parsed. See an internal note.

A model that habitually adds an undeclared key (for example `replace_all` on pi's `edit`, which never supported it) is now refused once and corrects. A declared-but-unused key (ranked `context_search`'s raw-only parameters) keeps its note instead.

## The refusal travels as text

pi-agent-core validates arguments before `execute` and keeps only `error.message` from anything it catches (`prepareToolCall` in `agent-loop.js`), so no error class or field can reach a reader. The refusal is therefore a coded envelope, `{status:"error", tool, error:"invalid_argument", message}`, serialised into that message, and `tool-refusal.ts` reads the code back from the text block. Do not add an error subclass and expect it to survive; put the code in the envelope.

`ToolInputError` and `ToolAuthorizationError` (`tools/common.ts`) are `PlatformRefusalError`s, so a tool's own "X required" is a refusal logged at warn, never a lesson.

## Argument errors never arm the save-a-lesson nudge

The `save_memory` nudge (`memory/turn-failures.ts`) leaves a refused argument alone. Before the change a `context_search` argument error sent main to `save_memory` on Engram. The nudge also skips a shell command that finished non-zero with no output except exec's exit line (`execExitCodeLine` in `bash-tools.exec-stop-reasons.ts`) and the `read` tool's `ENOENT`: both are expected outcomes (a probe for a file that does not exist yet, `which` exiting 1 for an absent binary). See [[save-memory]].

## Two callers that do not get the aliasing

- `/tools/invoke` skips the model path's argument aliasing, so a script must give tools their declared spellings (`old_string`, `destinationPath`, `entity_type`, `jobIds` with `reason`). It does read pre-rename vault and connection refs in its body the same way as the model path. It also hides a thrown error's message behind "tool execution failed"; the gateway log has the text. `exec` is refused there with a clear "send it as a turn".
- A teammate call to an agent that `agents_list` shows with `dispatchable: false` (Engram, passthrough) says the agent is on the roster but cannot take team chat messages, with the roster's reason (`systemAgentDispatchBlock` in `agents/policy/system-agents.ts`, read by both). `sessions.resolve` refuses a link passed as `key` by its shape and names the key a chat link (`/chat/agent/<agentId>/<rest>`) points at.

Evidence and the shakedown that found it: an internal note. Authoring rule for new tools: [router-coding](../../../dev-skills/router-coding/SKILL.md).
