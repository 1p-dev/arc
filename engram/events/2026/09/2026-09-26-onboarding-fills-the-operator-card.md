---
date: 2026-09-26
topic: first-run onboarding, operator card, language, USER.md
---

> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Onboarding fills the operator card, language included

Operator, 2026-09-26: when a new person first joins a Player One instance, onboarding must create their operator card properly, including their language; they suspected it still used the old USER.md method. Lane {onboard}, branch `lane/onboard-operator-card`, cut from v0.3.262.

## What the audit found

- The UI first-run path has no user facts of its own: `OnboardingGate` is provider auth, `BootstrapGate` renders the fixed `agent:main:aa:onboarding` chat and asks the gateway for the durable kickoff (`onboarding.kickoff`, `runtime/src/platform/onboarding-kickoff.ts`). `BrowserTimezoneHint` and `BrowserLanguageHint` sit outside the gates in `App.tsx`, so both hints reach the gateway during onboarding too.
- The playbook, `ops/deploy/templates/BOOTSTRAP.md`, stopped naming USER.md on 2026-09-24 (`4dcc20f3e`) and told the agent to write the card with separate calls: `contacts_manage` `contact.update` for the name (a tool the pre-flight never loaded, on a card id it had to find first), `operator_notes` sections for the notes, and `set_timezone` only if the operator happened to say where they were. It never set the card's `language` column (#752), so a new operator's voice notes had no card language and the transcriber guessed.
- Nothing seeds or writes USER.md any more (runtime workspace bootstrap, provisioned agents, Forge, sandbox workspaces, the dev gateway). BUT a `BOOTSTRAP.md` is seeded once and kept (`docker-setup.mjs` `seedTemplates` copies only a missing file, and only on the container's first boot; `ensureAgentWorkspace` uses write-if-missing). An instance provisioned before 0.3.257 whose operator never finished onboarding still held the USER.md-era playbook, and the 0.3.257 platform update that merges USER.md into the card does not run before onboarding completes. That person, coming back, would have written USER.md and got an empty card.
- `onboarding_complete` wrote only the setup marker, the doc removal and the agent's own identity.
- Stale but harmless: `runtime/scripts/e2e/onboard-docker.sh` and `runtime/scripts/docker/install-sh-e2e/run.sh` (upstream Docker e2e scripts, not in CI) still assert USER.md, SOUL.md, IDENTITY.md and TOOLS.md exist after onboarding; they check, they do not write. Left alone.

## What is true now

- `onboarding_complete` takes `operator: { name, language, timezone, notes }` and fills the card through the store (`updateContact`, one UPDATE, the same checks as the Contacts page and `operator_notes`). FILL, NEVER OVERWRITE: the name only while the card has the placeholder (`operatorCardName` undefined), language, time zone and notes only while empty. The result reports `operatorCard: { set, kept }`.
- Checked before anything changes: the language with `checkSpeechLanguage` (ISO 639-1, `invalid_language` plus suggestions, so `English` and `en-GB` both suggest `en`), the time zone with `checkIanaTimeZone` (with the browser hint for suggestions), notes against `OPERATOR_AGENT_NOTES_MAX_BYTES`, and a non-object `operator` (`invalid_operator`).
- Finishing the first-run chat (a `BOOTSTRAP.md` in the caller's workspace) is refused as `language_required` until the card will have a language, with the browser's `languageHint` returned to confirm, never used as the answer.
- Rollback now covers the card: an identity write failure restores the placeholder name and clears what this call filled.
- `operator` is refused (`access_denied`) from a sandboxed agent or a chat another instance started (the `operator_notes` rule); such a caller finishing its own docs never reads or creates the card. A call with no playbook and no `operator` (after onboarding) never opens the store.
- `operator_notes` `read` returns `languageHint` beside `timezoneHint`.
- `BOOTSTRAP.md`: the pre-flight also loads `operator_notes` and reads it once; the greeting is said in the browser's language when its hint is not `en`; a new step confirms the browser's time zone (or asks which city's time they keep); the card is saved by the finishing call's `operator`, not by separate writes a model can skip. A refusal for a bad language, zone or a missing language is fixed and retried silently.
- `ensureAgentWorkspace` replaces a `BOOTSTRAP.md` that differs from this build's template while setup is not complete (`refreshUnfinishedBootstrap`, atomic rename, never fatal, skipped when the build has no template). The playbook is the platform's, not the operator's, so an unfinished workspace always follows the current one.
- `first-run-guide` says lasting facts about the operator go on the card with `operator_notes`, never in a file.

## Tests

- `platform-tests/unit/onboarding-complete-tool.test.ts`: real contacts store in memory. The card is created with name, language, time zone and notes and the workspace holds only the marker (no USER.md); no language refused and nothing changed; wrong code or zone refused with suggestions before the store is read; a filled card is left byte-identical; a partly filled one gains only its gaps; a card with a language needs nothing more; after onboarding the store is untouched; a sandboxed or hosted caller cannot write it; rollback empties the card again; the playbook never names USER.md and saves through `operator`.
- `runtime/src/agents/workspace.test.ts`: a stale unfinished `BOOTSTRAP.md` is replaced by the template and no USER.md appears; a completed workspace's copy is left alone.
- `runtime/src/agents/tools/operator-notes.test.ts`: `read` shows the browser's language as `languageHint` and never writes it to the card.

## Not done, on purpose

- Existing instances whose card has no language (dev-host among them) are not backfilled: the prompt's nudge (`operator_notes` `set_language`) and the browser hint already cover them.
- No dedicated "how to address them" field: it stays in the notes' About section, as the 2026-09-23 design left pronouns and the rest in the notes text.

## Curation follow-up

Corrected in place: an internal note (the `onboarding_complete` bullet and what onboarding collects). Obvious related nodes: an internal note.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- an internal note
- [contacts directory](../../../concepts/decisions/contacts-directory.md)
- an internal note
