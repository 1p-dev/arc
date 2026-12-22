> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# user_prompt retired: cards are how agents ask (lane cards-retire-user-prompt, 2026-10-08)

Ruling 48 of an internal plan Branch `lane/cards-retire-user-prompt`, six commits from `1b4c00152` to `c62900aa2`; the lane file an internal plan carries the status with every `file:line`. The concept `engram/concepts/tools/user-prompt.md` is already rewritten to open with the retirement.

## What a future agent must know

- **There is no `user_prompt` tool.** A question is `ui_show`: `confirm` for a yes or no, `choice-cards` for one pick, `form` for several answers or a secret. The `form` template takes the field list the old tool took (`text`, `choice`, `multi-choice`, `confirm`, `secret`, `key-value`, `persist` on a secret). The answer is the card marker, `answers/<id>: <value>` per field and `__vault/<id>: {"source":"vault","provider":"easy","id":...}` per secret. There is no `persisted` block: every card capture is kept, under the `persist` name when "Save permanently" is ticked and under `capture-<uuid>` otherwise.
- **A connection adapter's setup step is the `form` template's data as it stands.** `runtime/src/connections/setup-forms.cards.test.ts` expands every adapter step through the real template and the canon.
- **Sandboxed (and support) agents hold `ui_show`**, built-in templates only: `ExpandContext.builtinOnly`, recorded as `details.template.builtin` beside the result so the rebuild draws the same card, and a jailed cards layer (`UI_CARDS_NANO_SANDBOXED`) with the built-in quick list. Reason: a project's saved view or preset carries the operator's data in its defaults, and a card shown in a Telegram turn is projected to that chat, so a prompt-injected jailed agent could otherwise send the operator's saved figures to a stranger. Components are allowed: the canon gates links (https/mailto), pictures (https without SVG, or the instance's own signed routes) and secrets, and templates expand to the same components anyway. Withheld from public links like the old tool.
- **The user-prompt skill is deleted** and pruned on tenants through `RETIRED_UNIVERSAL` (`runtime/scripts/build-skills-index.mjs`, fallback in `agents/skills/sync.ts`) and dropped from every role's hints through `RETIRED_HINTED_SKILLS` (`agents/prompt-config/config.ts`). A deleted bundled skill needs both lists, or tenants keep a loadable stale copy.
- **History stays readable.** `ui/src/components/chat/UserPromptCard.tsx` now draws an old call read-only (title, description, labels, options; no inputs, no send). `UserPromptResponseCard` draws old answers. The runtime's warn-only check of the old marker (`agents/tools/user-prompt-verify.ts`, `user-prompt-answer-check.ts`) stays for history and forgeries; `user-prompt-verify.test.ts` fails if any UI source composes the marker again.
- **The old card used to come back interactive after a reload**: it remembered answers only in module memory, and the tool result always said `waiting`. Read-only history removes that.
- **Names that stay because they are stored data**: the vault provenance source type `user-prompt` (marks a captured secret write-only for life), the legacy `credentials/user-prompt/` directory, and the module `vault/user-prompt-vault.ts` that every card capture is saved through. Renaming is a data migration, not a cleanup.

## Open, with owners to decide

1. `evals/agent/generic-connection-flowdown.test.ts` still drives the old form and fails at its first form. A card rewrite needs the player-one-test client (`platform-tests/player-one-test/src/gateway-client.ts`, id `gateway-client`, mode `backend`) to connect as the operator's chat UI: the door gives card presses and vault tickets to nothing else.
2. The capture route's `user-prompt` operation (`gateway/player-one-http/handler.ts`, `vault/capture.ts`) has no client; removing it is a vault change.
3. Form card descriptions render as plain text (`FormFlow.tsx`, `field.tsx`), so Markdown links in setup forms show literally (composer lane open item 1).
4. A typed custom choice (`allowCustom`) may be refused at the door (composer lane open item 2).
5. `gateway/session-activity.ts` reports a chat sitting on an old waiting `user_prompt` call as `waiting_for_user`; a waiting card does not produce that state.

## For the triage run

These concepts still describe `user_prompt` as current and want a line pointing at the retirement (they are dated memory; nothing in them is wrong about the past): `decisions/flowdown-compiler-runtime-model.md`, an internal note, `preferences/operator-language.md`, an internal note, `problems/state-dir-vs-homedir.md`, an internal note, `tools/vault-secret-recovery.md`, an internal note.

## Gotchas met on the way

- `oxfmt` on a file that was not formatter-clean at the base rewrites all of it (`ui-cards/rebuild.test.ts` grew 258 lines). Check the base copy with `oxfmt --check` first and format only files that were clean.
- The secret scanner checks changed lines: re-indenting a skill's example that held a Gmail placeholder address tripped it. `example.com` addresses are allowed.
- Seven platform unit files fail at import on `main` with `Cannot find module 'player-one/plugin-sdk/provider-auth'` from `runtime/src/agents/auth-profiles/symlinks.ts` (`agent-provision-export-surface`, `agent-provision-resolution`, `agent-tool-allowlist-reader`, `agent-tools-profile-deny`, `agent-tools-stored-override-precedence`, `engram-agent-immutability`, `sandbox-provisioned-tools-parity`). Confirmed at `97ed38ab6` in a detached worktree: not caused by this lane. The platform vitest config lacks that alias.
- Two precedence pins and the allow-order snapshot on `main` predated `ui_show` and `ui_update` riding every turn; they now match the code.

## After the rebase onto ruling 49 (same day)

- The cards section is now update-live's two lines plus template names (DECISIONS 49). A sandboxed agent gets its own two lines (`UI_CARDS_NANO_SANDBOXED`) and the built-in names only.
- The template guide (`ui_show` with only `template`) also resolved names in the chat's project; for a jailed agent it now teaches built-ins only (`registry.guide(name, projectId, { builtinOnly })`). Any new path that resolves a template name for a turn must take the same flag, or a jailed agent can read a project's saved template.
- What a `form` secret answers with is taught by the `form` template's guide (`runtime/assets/ui-templates/form.json`), not by the `ui-cards` skill, which is components-only after ruling 49.
- Decided by the coordinator: the connection-flowdown eval moves to a later evals lane, the capture route's `user-prompt` operation to a later vault lane, and the form-description Markdown gap to the parity lane.

## Current retrieval

- an internal note
