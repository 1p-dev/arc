# An always-on rule's cost is stated and agreed before the line is written

Decided by Frank on 2026-11-11, after a live check on the dev host. When the operator asks for an always-on rule ("from now on, in this project, always answer in British English") and the agent saves it in a shared instruction file (`PROJECT-AGENTS.md` for the project, `ALL-AGENTS.md` for the site), the agent first says that the rule applies to every future turn in that scope and adds prompt tokens to each, asks to go ahead, and writes the line when the operator says yes.

The live check showed the opposite order: the agent wrote the line, then said in its reply that the rule applies to every future turn and adds prompt tokens. The operator heard the cost after it was committed.

## The yes is its own reply

An instruction the operator already gave in the same message does not count as the yes. The point is that they hear the cost first, and every always-on write starts from an operator who has just asked for the rule, so a carve-out is what keeps the rule from reading as redundant. The agent answers with the cost and the question, ends the turn, and writes on the operator's next message. The rule covers the shared scopes (`ALL-AGENTS.md`, `PROJECT-AGENTS.md`); an agent's own `AGENTS.md` costs only that agent, and the existing wording already limited the clause to files other agents share.

## Where it lives now

- `runtime/assets/skill-data/nano-saving-memory/SKILL.md`, the base prompt (force-loaded every turn), last sentence but two. It keeps the clause short and carries the reason: "tell the operator it applies to every future turn in that scope and adds prompt tokens to each, and ask to go ahead, even though they asked for the rule, so they hear the cost first; write it on their yes." The file went from 4,288 to 4,398 bytes, under its 4,500 ceiling.
- `runtime/assets/skills/agent-memory/SKILL.md`, "Always-on rules": the full rule. Cost, then "ask whether to go ahead; write the line when they say yes", in a reply of its own and in plain words, with the reason that the message that asked for the rule was sent without the cost in front of the operator.
- `runtime/assets/skill-data/ui-agents/SKILL.md` restated the old duty in one sentence about the All agents page ("tell the operator before a shared-scope write that it costs recurring prompt tokens"); it now ends "and write it once they say yes". `agent-memory` stays the owner of the rule.

## Pins

`platform-tests/unit/base-prompt-split-jobs-saving.test.ts`: the base prompt must contain the cost-and-ask clause (the earlier pin on "tell the operator it applies to every future turn in that scope and adds prompt tokens to each" stays), and a new case asserts the three parts of the `agent-memory` rule (ask whether to go ahead, a reply of its own ahead of the write, the asking message is not the yes). The existing "moved word for word" pin on "Before writing a shared scope, tell the operator it applies to every future turn in that scope" still holds because the new text extends that sentence rather than replacing it.

## Gotcha: a model drops a rule that looks redundant

The first form of the duty (cost told, no ask, no carve-out) sat in `agent-memory` and was ignored by an agent that had the skill loaded; moving a short version into the base prompt alone (3feaac0437) still left the order wrong, because "tell the operator" is satisfied by a sentence after the write. The fix that holds is in the wording of the order: the cost, a question, a yes, then the write.

## Verification

A live re-check is owed on the dev host once a build carrying these skills is there: ask a project agent for an always-on rule and confirm it replies with the cost and the question, writes nothing, then writes `PROJECT-AGENTS.md` after a "yes".

## Curation follow-up

Quick corrections made in this change: the three skills above and their test pin. Obvious related nodes: [persistent-instruction-scopes](../concepts/decisions/persistent-instruction-scopes.md) (the scopes and their prompt order) and an internal note (the split that made `agent-memory` the owner of the scope rule). This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; sleep or an explicit inbox run should search Fold and fold this into the right concept and event.
