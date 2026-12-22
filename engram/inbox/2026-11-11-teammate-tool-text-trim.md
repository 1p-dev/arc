# The teammate tool's text sent to the model is 28% shorter, and what in it is load-bearing

**Date:** 2026-11-11. **Asked for by the operator:** "can we not just make that tool a little more trim .. is there bloat there?", agreed as a tightening of the wording for everyone. File: `runtime/src/agents/tools/teammate-tool.ts`. Tests: `runtime/src/agents/tools/teammate-tool.test.ts`.

## What changed

Only description strings: the tool's own description and each parameter's. No parameter, type, enum, limit, validation, refusal text or behaviour changed. The source with every description literal blanked is byte-identical before and after.

Characters, the tool's description plus every parameter's: 5,368 before, 3,862 after (1,506 fewer, 28.1%; about 375 tokens a call at four characters a token). Every session that has the tool loaded pays this on every call.

| Part | Before | After |
| --- | --- | --- |
| tool description | 797 | 632 |
| `model` | 829 | 498 |
| `auto` | 466 | 265 |
| `effort` | 296 | 176 |
| `label` | 370 | 292 |
| `pinnedFiles` | 357 | 270 |
| `title` | 304 | 184 |
| `tools` | 278 | 234 |
| `agentId` | 246 | 147 |
| `team` | 235 | 224 |
| `to` | 229 | 204 |
| `message` | 205 | 152 |
| `hours` | 171 | 120 |
| `description` | 116 | 99 |
| `replyTo` | 106 | 82 |
| `sessionKey` | 99 | 80 |
| `role` | 90 | 63 |
| `skills` | 89 | 72 |
| `pinnedText` | 85 | 68 |

## How the words were saved

- **The model rule is said once.** `model`, `auto` and `effort` each spelt out the operator's ruling of 2026-09-09 (leave routing alone unless the operator asked, or a skill, brief, AGENTS.md or team page being followed names one). `model` now carries it in full, with the two reasons that are never a reason (the task feels hard, a dearer model might do better); `effort` and `auto` point at it ("omitted on its rule", "as with `model`"). The three together went from 1,591 to 939.
- **A parameter names its action by the bare word.** "action=start only." became "start only.", "action=send:" became "send:". The tool's description spells each action once as `action=start`, `action=send` and `action=wait`, and a test holds it to that, because the bare words rest on it.
- **"Optional." is gone** from the start-only parameters. The schema already marks them optional, and the two that a start or a send refuses without (`title`, `message`) still say "Required".
- **replyId and replyTo are explained once**, in `replyTo` ("cosmetic correlation, never routing or delivery"), where the tool's description and the parameter both said it.

## Sentences that kept their meaning because of a ruling or an observed failure

- `title` is "Required": a model asked nicely still left it out on dev-host (operator, 2026-09-16), and it is "the short line people see for this session" (operator, 2026-11-11, sessions of one agent are told apart by it).
- `model`: the whole omit rule, and "Strict": a model the catalogue lacks is refused by name and no session is created, an unavailable one falls back.
- Tool description: "How sends show is the operator's team_chat_display setting; never narrate, repeat or announce one" (2026-09-24, an agent apologised and invented workarounds when asked to show less).
- `message`: no callback or return sessionKey in the brief, because the gateway attaches the sender route (2026-07-28).
- `agentId` names an agent on a connected instance for send and wait too, because it has no session or label here (the paired journey, 2026-09-21); `to` and "send needs no sessionKey" in a shared chat (operator, 2026-09-23); `wait` returns at once and never blocks.
- `label`: on send it targets an EXISTING session (a live send by label timed out before the parameter was advertised, 2026-07-31); on start it is the new session's position, taken over from an ended session below, which keeps `<label>~<id>`.
- `team`: name the team on every start while founding it, since starts in one turn run together (review finding N3, 2026-11-10).
- `pinnedFiles`: to change a file's text, edit it and tell the session; a live session is pinned with the pins tool.
- Every start-only parameter still opens with its action, because the schema is flat and fields were being offered to the wrong action (the parity guard in the test file).

## What was cut, in case it is missed

- `title`: the second example ("Chasing the login bug") and "longer titles are trimmed at a word boundary".
- `pinnedFiles`: the example "such as its directive and the shared one for its level" (the arc skills say what to pin).
- `model`: "exactly as an operator pinning it from the dashboard would".
- `auto`: that the decision model picks "from the connected models and the operator's routing", "before its first turn", and "no session created" on the refusal (the refusal text says what to do).
- `effort`: "Travels with `model`" (an effort can be named alone) and "otherwise let the model's routing entry and the instance defaults decide".
- `label`: the example "an ACP coding-harness session spawned with a label".
- Tool description: that an agent on a connected instance "may take a long time" (it now says its answer arrives up to 24 hours after each send).
- `role`: "manager or worker", which the enum says.

## Why it stopped at 28% and not a third

The remaining text is rulings, fixes and limits the schema does not carry (20 pins, 8 skills, 48 and 200 characters). Reaching a third needs about 290 more characters, and the candidates are all load-bearing here: the `label` take-over clause (about 120), the `team` founding note (about 130), "Accepted sends report hopsRemaining for the causal chain" and "ACP harness targets relay their final answer here" (about 107 together), and the `tools` sentence on what fails a start (about 136). The first two are read only by arc sessions, which load the arc skills, so moving them into those skills is the one further cut that would lose nothing; it is a change to the skills, not to this text.

## Tests

`teammate-tool.test.ts` pins the bare action words where it pinned `action=start` and `action=send` in parameter descriptions, pins `action=<name>` for all three actions in the tool's description, and has a new ceiling: the tool's description and its parameters' together stay at or under 4,000 characters. A new parameter may need the ceiling raised; a longer sentence for an old one should not. No snapshot or size budget elsewhere reads this text: the tool catalogue snapshot holds the registry's own one-line mirror (`runtime/src/agents/tools/registry/catalog.ts`), which was not touched.

Measured by extracting every `description:` string literal from the source file and summing lengths; the same extraction with the literals blanked is what proved the schema's shape unchanged.

## Curation follow-up

No existing concept was corrected. Obvious related files: `engram/inbox/2026-11-10-prompt-tab-per-call-total.md` (per-call prompt totals), an internal note, an internal note. `task_spawn_worker` (`runtime/src/agents/tools/jobs/task-spawn-worker.ts`) carries the same three-times model rule in its `model`, `effort` and `auto` descriptions and was not touched.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
