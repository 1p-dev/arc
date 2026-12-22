> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# user_prompt on the card: the answer byte for byte, the switch, and what a future agent must know

Date: 2026-10-08. Lane `cards-composer` of the UI cards build (slice 2), branch `lane/cards-composer`. Design: an internal plan Lane record with every file and line: an internal plan (an internal plan, no longer in the tree). Concept to update when this is triaged: [engram/concepts/tools/user-prompt.md](../../../concepts/tools/user-prompt.md).

## What changed for `user_prompt`

- On a web chat turn the tool shows its form as the `user-prompt` card: it calls `ui_show` with the template underneath, the prompt id is the card id, and the result is today's plus `uiId`. On any other turn, and for any form the card cannot carry yet, the result is today's, byte for byte, and the UI draws today's `UserPromptCard`. The switch is `USER_PROMPT_ON_CARDS` in `runtime/src/ui-cards/user-prompt-alias.ts`; rollback is setting it to false.
- The agent reads exactly what it read before. The door composes the `<!-- user_prompt_response:<id> {...} -->` text with a verbatim port of the card's composer (`runtime/src/ui-cards/user-prompt-compose.ts`). The one deliberate difference: inside the marker's JSON, `<`, `>`, `&` and `/` are written as `\u003c`, `\u003e`, `\u0026`, `\u002f`, the same JSON value, so no answer can close the comment early. The readable lines are untouched; labels with `&` or `/` stay as they are.
- A card built from the `user-prompt` template answers in today's text whoever showed it; the `form` template (the same expander, the name the quick list offers) answers with the card marker. Tests that want a generic form with the card marker use `form`.
- Forms still on today's card, with the log line `evt=user_prompt.card_held` and a reason: `custom_answer` (the door refuses a choice outside the declared options even with `allowCustom`), `rich_description` (FormFlow's and the field shell's descriptions are plain text, while today's card draws Markdown with line breaks), `no_title`, a channel turn, and a card the builder refuses.

## How the pieces join (each was a fault between lanes)

- A skip is FormFlow's `allowSkip`: it raises the form's own `submit` with `skipped: true` among the press values. The template must not list `skip` as a final action (the builder refuses an undeclared final action: every default form was refused live until 2026-10-08), the surface must carry the flag (`UiSurface.tsx`), and the door takes `skipped: true` only on a skippable FormFlow (`spec-fields.ts` `FORM_SKIPPED_KEY`). The template fixture suite now applies the builder's declared-final-action rule to every fixture.
- The door composes in two places: the acceptor (`accept.ts`, the `composeAnswer` collaborator) and, for a press carrying secrets, the vault promotion after it saves (`vault-promote.ts` `withPromotion`'s third argument, which hands the composer the saved references by vault name and the saved item's name when the operator kept it). A new composer must be wired into both.
- An answer's values go into the card's data model from the card marker (`watch.ts`, `rebuild.ts`); a user-prompt answer carries today's marker instead, so both fall back to `userPromptAnswerValues`, or the answered card shows its seeds.
- The rebuild replays a `user_prompt` call whose result carries a `uiId` through the same `userPromptShowArgs` mapping the tool used.

## Testing it

- `platform-tests/unit/user-prompt-parity.test.ts` is the gate. Its oracle is today's composer transcribed from `UserPromptCard.tsx` at `07c2c6b19`, pinned by a SHA-256 of the card's composition block: change the card and the suite fails until the oracle and the runtime port follow.
- `runtime/src/ui-cards/user-prompt-alias.e2e.gateway.test.ts` and `user-prompt-alias.vault.e2e.gateway.test.ts` drive the real door, store, catalogue, rebuild, capture route and vault.
- UI tests in a lane worktree need `@a2ui/web_core`, which the main checkout's `ui/node_modules` lacks: point the worktree's own `ui/node_modules` link at the integration worktree's (`<sdui-integration-worktree>/ui/node_modules`), never install through the shared link.
- The repo's secret scan flags `secrets: ...` assignments; a `// secret-scan-ok: <why>` on the line is the accepted answer. A `git rebase --continue` commits a step without the hook, so check the scan state after a rebase that resolved conflicts.

## Current retrieval

- an internal note
- an internal note
