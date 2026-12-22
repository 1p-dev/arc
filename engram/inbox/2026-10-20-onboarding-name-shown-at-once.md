---
date: 2026-10-20
topic: first-run onboarding, operator name, operator card, contacts.changed
---

# Onboarding: the operator's name is shown the moment they give it (2026-10-20)

Lane `lane/onboarding-name`, cut from `origin/main` at `cd443030d7`. Operator report: during onboarding the agent asked what they wanted to be called, they answered, and the name shown for them in the UI stayed "Player One" until the last step, when the site appeared. Expected: saved and shown as soon as they give it.

## Cause

Nothing wrote the name until the end. `ops/deploy/templates/BOOTSTRAP.md` step 3 ("Their name") only asked; the playbook said "nothing said here is saved until you finish", and its "Save what you learned" section handed the name to the finishing call, `onboarding_complete(operator: { name, ... })`, which fills the card in `planOperatorCardFill` (`runtime/src/agents/tools/onboarding-complete.ts`). The preflight-loaded card tool, `operator_notes`, could set the time zone and the language but had no action for the name, and `contacts_manage` was deliberately dropped from onboarding on 2026-09-26 (it needed a card id and a tool the preflight never loaded). So the first write of the name was the same call that opened the site.

The UI was not at fault. `OperatorIdentityProvider` (`ui/src/contexts/OperatorIdentityContext.tsx`) wraps `BootstrapGate` in `App.tsx`, the onboarding chat's user row (`UserMessage.tsx`) reads `useOperatorIdentity()`, and the provider reads `contacts.operator.get` again whenever `contacts.changed` names the card. `updateContact` emits that event and the gateway broadcasts it (`gateway/server/contacts-events.ts`, 200 ms coalesce, write scope, which the UI connection holds). The existing test `ui/src/test/operator-identity.test.tsx` ("reads the card again when the runtime says it changed, and not for any other contact") already pins the UI half, so no UI change was made.

## Fix

- `runtime/src/flowdown/runtime/operator-card.ts`: `operatorNameFromText` (one line, whitespace collapsed; the rule `onboarding_complete` had inline, now shared) and `setOperatorName` (writes `displayName` through `updateContact`, so `contacts.changed` fires; overwrites, since the operator's own word is the newest fact; answers the identity).
- `runtime/src/agents/tools/operator-notes.ts`: new action `set_name` with a `name` parameter. A blank or missing name is refused `missing_field`. The jailed and hosted refusals at the top of the handler cover it, so sandboxed agents (which do not have the tool, and no longer have `onboarding_complete`) are unchanged.
- `ops/deploy/templates/BOOTSTRAP.md`: step 3 applies the name on the spot with `operator_notes` `set_name`, mirroring how step 1 renames the agent; a name given later in the chat, or changed, is set again the moment they give it; "nothing is saved until you finish" now excepts the two names; the finishing call still carries `operator.name`, which is kept when already set and fills it only if the earlier write never happened. Unfinished workspaces pick up the new playbook through `refreshUnfinishedBootstrap`.
- `runtime/src/agents/prompt/operator-section.ts`: while the card has no name, the operator block says to put it on the card with `operator_notes` (`set_name`) when they give it. Only in the operator's own chats; the name-only block for sandboxed and hosted turns still says nothing for an unnamed operator.
- `runtime/assets/skills/operator-notes/SKILL.md`: documents `set_name` and when to use it.
- `onboarding_complete` keeps FILL, NEVER OVERWRITE for every field, the name included.

## Residual risk

If a model changes the name later in onboarding but skips `set_name` and passes only the new name to `onboarding_complete`, the card keeps the earlier name (fill, never overwrite). Before this change the last name passed always won, because nothing was written earlier. The playbook, the tool description and the per-turn prompt nudge all say to set it again on every change; making the finish overwrite the name was rejected because it would break the fill-never-overwrite rule for cards filled before onboarding (restored, migrated or set by hand).

## Tests

- `runtime/src/agents/tools/operator-notes.test.ts`: "puts the operator's name on the card the moment they give it, and tells the open pages" (collapses whitespace, a later change replaces it, each write emits `contacts.changed` naming the card), "refuses set_name without a name and leaves the card as it was", and `set_name` added to the jailed and hosted refusal table.
- `platform-tests/unit/onboarding-complete-tool.test.ts`: "shows the operator's name the moment they give it, before onboarding finishes, and finishing keeps it" (first-run workspace with the real playbook: the card has the name and the event fired while there is no completion marker and BOOTSTRAP.md is still there; a second name replaces it; `onboarding_complete` then reports `kept: ["name"]`), and the playbook pin now requires `operator_notes` `set_name` in step 3 and the "set it again" rule, while still refusing `set_timezone`, `set_language` and `contacts_manage` in the playbook.
- `runtime/src/agents/prompt/operator-section.test.ts`: the unnamed sentence carries the `set_name` nudge.
- All of the above fail on the pre-fix sources (checked by restoring the five source files to `origin/main` in the lane and running them: 7 failures) and pass with the fix.

## Verification gotchas

- `platform-tests/unit/onboarding-kickoff.test.ts` cannot run in a fresh lane worktree: `platform-tests/vitest.config.ts` aliases `player-one/plugin-sdk/curated-models` (and other SDK subpaths) to `runtime/dist/...`, and a lane has no `dist`. It fails at collection with "Cannot find module 'player-one/plugin-sdk/curated-models'", unrelated to the change; its playbook pins (opening line, step order, `site_admin` rename) were read and are untouched.
- `pnpm test -- <files>` in `runtime/` plans two sub-lanes (base and unit) and runs them at once, so `PLAYER_ONE_TEST_WORKERS=2` means up to four workers; use `PLAYER_ONE_TEST_WORKERS=1` to stay at two.

## How to confirm on a fresh onboarding

Start a fresh instance (or reset onboarding), answer the agent's name question, then answer "what should I call you?". Your own messages in the onboarding chat should switch from "Player One" to the name within about a second, before the time zone question. Then say "actually, call me X": it should change again at once. After the site opens, the sidebar and Contacts card show the last name given.

## Curation follow-up

Corrected in place: an internal note (a bullet for the on-the-spot name save, and the `onboarding_complete` bullet). Obvious related nodes: `engram/events/2026/09/2026-09-26-onboarding-fills-the-operator-card.md`, `engram/events/2026/10/2026-10-16-onboarding-names-the-agent-first.md`, `engram/concepts/decisions/contacts-directory.md`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
