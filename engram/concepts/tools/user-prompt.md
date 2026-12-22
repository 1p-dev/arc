---
created: 2026-04-07
updated: 2026-10-08
---
# user_prompt tool (retired)

**Retired 2026-10-08** (an internal plan). Agents ask with cards. Everything from "The tool as it was" down is history.

Current vocabulary for "What replaced it" below: the template system it names (`confirm`, `choice-cards` and `form` templates, `expandForm`, `ui_templates`, `ExpandContext.builtinOnly`) was itself replaced by recipes on 2026-10-09 (ruling 60). Asking is now `ui_show` with a recipe or components: `yes-or-no`, `one-tap` or `pick-one`, and `fields` for several answers or a secret; the answer marker, the vault capture and the retirement mechanics are unchanged. Current nodes: an internal note.

## What replaced it

- **Asking is `ui_show`.** A yes or no is the `confirm` template, one pick is `choice-cards`, several answers or a secret is `form`. The `form` template takes the same field list the tool took (`text`, `choice`, `multi-choice`, `confirm`, `secret`, `key-value`, with `persist` on a secret) and expands it to one FormFlow (`runtime/src/ui-cards/templates/expanders/form.ts`, `expandForm`). The answer is the card marker: `answers/<id>: <value>` per field, `__vault/<id>` with the native vault reference per secret. There is no `persisted` block any more: every card capture is saved durably, under the `persist` name when "Save permanently" is ticked and under a `capture-<uuid>` name otherwise (`ui-cards/vault-promote.ts`).
- **Teaching.** The cards nano layer (ruling 49) tells every agent that holds `ui_show` to show choices and forms as cards and to learn a template by calling `ui_show` with only `template`; every skill that collects input names the three templates; the `form` template's guide (`runtime/assets/ui-templates/form.json`) says a secret field answers with its vault reference. The `nano-main-router` line went with ruling 49. The `user-prompt` skill is deleted, listed in `RETIRED_UNIVERSAL` (`runtime/scripts/build-skills-index.mjs`, fallback in `agents/skills/sync.ts`) so tenants' copies are pruned, and in `RETIRED_HINTED_SKILLS` (`agents/prompt-config/config.ts`) so every role's hint list drops it.
- **Channels.** On a Telegram turn the runtime projects the card (`ui-cards/channels/`): a choice or a confirmation becomes buttons, a form or a secret a link to answer in Player One. Slack, Discord, Teams and Signal do not show cards yet; `ui_show` refuses there and the agent asks in words, with a form or a secret answered in Player One.
- **Sandboxed and support agents** hold `ui_show` where they held the tool (`SANDBOX_BUILTINS`, `JAIL_FLOOR`, `SUPPORT_TOOLS`; withheld from public links in `OPEN_TURN_WITHHELD_TOOLS`). A jailed agent's card is drawn from built-in templates only (`ExpandContext.builtinOnly`, recorded as `details.template.builtin` so the rebuild draws the same card), because a project's saved view carries the operator's data and a channel turn sends the card to the chat. Its prompt gets its own two lines (`UI_CARDS_NANO_SANDBOXED`) and the built-in template names; the guide `ui_show` returns for a template asked for without data is built-in only too (`templateGuide(..., { builtinOnly })`); it cannot load the `ui-cards` skill.
- **Connections.** An adapter's setup step is the `form` template's data as it stands (`runtime/src/connections/setup-forms.cards.test.ts` expands every step).

## What stays, and why

- **History renders.** `ui/src/components/chat/UserPromptCard.tsx` draws an old call read-only (title, description, each field's label and options; no inputs, no send). `UserPromptResponseCard.tsx` still draws old answers from the marker.
- **The old marker is still read where history becomes a turn.** `agents/tools/user-prompt-verify.ts` and `user-prompt-answer-check.ts` keep their warn-only check (ruling 37). No new turn carries the marker: a pin in `user-prompt-verify.test.ts` fails if any UI source composes it again, and the check never reads a card answer.
- **Vault names that are stored data.** The provenance source type `user-prompt` (it marks a captured secret write-only for life), the legacy credential directory `credentials/user-prompt/`, and the module `vault/user-prompt-vault.ts` that every card capture is saved through. Renaming any of them is a data migration.
- **Not yet removed.** The browser capture route's `user-prompt` operation (`gateway/player-one-http/handler.ts`, `vault/capture.ts`) has no client left; the live eval `evals/agent/generic-connection-flowdown.test.ts` still drives the old form, and needs the player-one-test client to connect as the operator's chat UI before it can press a card.

## The tool as it was

Interactive structured-input tool for agents. It replaced plain-text questions with typed form fields rendered inline in the chat thread.

From 2026-07-17 it was one of two structured-input paths: a channel's own native control was preferred when it fit, and `user_prompt` covered everything a native control could not express. See "Channel-native input routing" below.

## Channel-native input routing

Added 2026-07-17. The main agent router no longer treats `user_prompt` as the only valid way to ask the user something structured. It prefers a suitable native channel control and falls back to `user_prompt`.

The rule lives in `plugin/skills-agent/main/nano-main-router/SKILL.md`, which is force-loaded into the main agent every turn (listed in `runtime/src/agents/prompt-config/config.ts`, "main-specific loop extensions"). Its wording: when you need the user to choose, confirm, or supply structured input, use the interaction native to their current channel when it fits, otherwise use `user_prompt`. It still bans plain-text numbered or bulleted option lists when a native control or form is available.

Ownership split:

- **Channel skills own their native controls and the exact payload.** `channel-telegram` carries the `oc_message` button recipe and the cron-specific rule; `user-prompt` does not restate it.
- **`user-prompt` opens with "Check the current channel first"** and points at the channel skill. It keeps the cases native controls cannot express: free text, multiple fields, multi-choice, per-option descriptions, key/value config, and secure or durable secret collection.
- **Never collect a secret through plain channel text or a button callback.** Both skills state this; it is the one hard boundary the routing rule does not relax.

### Telegram inline buttons

Telegram agents send native inline buttons through `oc_message action=send` with a nested `buttons` array (an array of rows). Validation is `readTelegramButtons` in `runtime/extensions/telegram/src/action-runtime.ts`:

- Every button requires `text` and `callback_data`. The field is `callback_data`, **not** `data` -- `data` is simply not read, so the button fails with `buttons[r][c] requires text and callback_data`.
- `callback_data` is capped at 64 characters (`callback_data too long (max 64 chars)`). Telegram's own limit is 64 **bytes**, and the check is on JS string length, so a multi-byte callback value can pass local validation and still be rejected by Telegram. Keep callback values short and ASCII.
- Supported styles are `success`, `primary`, and `danger` (`TELEGRAM_BUTTON_STYLES`, declared as `["danger", "success", "primary"]`). `secondary` is rejected. `style` is trimmed and lower-cased before the membership check; a non-string `style` throws.
- `text` and `callback_data` are trimmed. Empty rows are dropped, and if every row is empty the result is `undefined`.

A tap is **not** a special event type: the callback handler converts it into a normal inbound Telegram message whose text is the callback value, via `buildSyntheticTextMessage` in `runtime/extensions/telegram/src/bot-handlers.runtime.ts`, dispatched with `forceWasMentioned: true` and `messageIdOverride: callback.id`. Make callback values meaningful to the receiving agent, because that string is what it reads as the user's message.

Availability is capability-gated. The agent only sees the button hint when the runtime capability `inlineButtons` is present (`inlineButtonsEnabled` in `runtime/src/agents/system-prompt.ts`); the hint reads `buttons=[[{text,callback_data,style?}]]`. When the capability is missing the prompt instead tells the agent to ask for `<channel>.capabilities.inlineButtons` to be set. Config key: `channels.telegram.capabilities.inlineButtons`, scope `off | dm | group | all | allowlist` (`TelegramInlineButtonsScope` in `runtime/src/config/types.telegram.ts`).

**Cron and saved prompts are the failure case that prompted this.** A prompt that merely says "send a Telegram message" does not imply buttons, so a scheduled agent will happily replace a one-tap confirmation with plain text. Saved prompts must require the buttons explicitly and include the payload shape. `channel-telegram` owns that instruction. When `oc_message` sends the visible reply, the agent must not repeat the same message in the ordinary assistant response.

Coverage: `runtime/extensions/telegram/src/action-runtime.test.ts` (schema and rejection cases, including `secondary`), and `tests/agent/telegram-native-buttons.test.ts` (agent behaviour -- asserts the reply names `oc_message`, contains `callback_data`, mentions `success` and `primary`, and contains neither `"data":` nor `secondary`).

Full session narrative: an internal note. Related: [[mid-turn-steering]] (the other Telegram-specific turn rule in the same skill), an internal note, an internal note, [[prompt-config-system]].

## Architecture

Uses the **tool-call/tool-result lifecycle**. The agent calls `user_prompt` with a field schema, the tool returns a `promptId` immediately, the UI renders a `UserPromptCard`, the user submits, and the response goes back as the next user message with structured JSON in an HTML comment (`<!-- user_prompt_response:ID {...} -->`).

The call is the end of the turn. The `user-prompt` skill states this explicitly: no text after the tool call, no further tool calls, no closing remark. Anything written afterwards renders as orphaned text above the form.

## Field types

| Type | Description |
|------|-------------|
| `choice` | Radio buttons, optional custom input |
| `multi-choice` | Checkboxes with min/max validation |
| `confirm` | Yes/no buttons with custom labels |
| `text` | Single-line labelled input; multiple text fields paginate one per slide |
| `secret` | Masked input, show/hide toggle; value captured by the vault, agent receives a reference |
| `key-value` | Dynamic add/remove rows, pre-defined keys option |

Use `text` for labelled fixed-meaning string inputs such as address, display name, slug, host, and port. Use `key-value` only when the operator defines both key and value, such as env vars or custom headers. Do not abuse `key-value` to collect labelled strings; it renders generic Key/Value placeholders and disabled key inputs.

**Deliberately excluded:** file upload (drag-and-drop handles it) and multi-line code or long-form text (chat input handles it).

## Plugin implementation

- `runtime/src/agents/tools/registry/tool-schemas.ts` -- `UserPromptInput` TypeBox schema
- `plugin/src/tools/user-prompt.ts` -- validates fields, returns promptId; registered as `createUserPromptTool` in `plugin/src/register-agent-tools.ts` (the root `plugin/index.ts` no longer names it -- see [[plugin-index-modularisation]])
- `runtime/src/vault/user-prompt-vault.ts` -- durable-vault side of `secret` fields (grants, exposure, item kinds, name validation)
- `plugin/src/vault.ts` -- in-memory secret transport keyed by opaque `vault:UUID` tokens, TTL expiration, never persisted to disk
- `runtime/src/vault/capture.ts` -- authenticated capture endpoint; `VaultCaptureIntent` has a dedicated `operation: "user-prompt"` variant carrying `promptId`, `fieldId`, `fieldLabel` and the optional `persist` block
- `runtime/src/vault/user-prompt-credentials.ts` -- **legacy** plaintext credential store, read-only contract retained by the compatibility bridge
- HTTP endpoints under `VAULT_BASE_PATH = "/__jobs__/vault"` (`plugin/src/http-handler.ts`), CORS in `runtime/src/vault/cors.ts`
- `user_prompt` sits in `TOOLS_COMMUNICATION` (`runtime/src/agents/tools/policy/agent-tool-groups.ts`), applied to roles in `runtime/src/agents/tools/policy/agent-groups-access.ts` -- see an internal note

## UI implementation

- `ui/src/components/chat/UserPromptCard.tsx` -- field renderers, pagination with animated slide transitions, keyboard nav (Enter=submit/next, Escape=skip, ArrowLeft/Right=page), ARIA labels; builds the `{ source: "vault", provider: "easy", id }` answer for secret fields
- `ui/src/components/chat/UserPromptResponseCard.tsx` -- renders the submitted answer
- `ui/src/components/assistant-ui/thread/AssistantMessage.tsx` -- custom `"user-prompt"` segment kind in `useMessageSegments` (the thread was modularised out of the old single `thread.tsx`)
- `ui/src/gateway/vaultApi.ts` -- browser client for the vault capture endpoint
- `ui/src/components/assistant-ui/AgentRuntimeProvider.tsx` -- `sendMessage` exposed on `ChatComposerCtx`

### Defensive rendering of persisted tool arguments

`user_prompt` arguments are untrusted at render time even if the tool schema rejected them during execution: the raw call is persisted before the result. The UI normalises `fields` to an array, validates each field id, and treats `type` as unknown until it matches a supported renderer. Invalid fields render a local diagnostic instead of taking down the thread.

The error boundary must surround the code that evaluates a segment. Constructing props through an inline IIFE and then passing the result to an `ErrorBoundary` throws outside the boundary; use a child helper component so evaluation happens during the protected render. Better tool diagnostics help the agent retry, but they cannot be the crash boundary because the malformed arguments already exist in history. See an internal note.

## Secret handling

Secrets never travel through LLM context. The browser posts the value straight to the vault; the agent receives a reference, never plaintext. The vault's job is keeping secrets out of **chat history**, not hiding them from every consumer -- a trusted server-side component still needs the plaintext to use the key.

**Current shape (verified 2026-07-24).** The browser posts to the authenticated vault capture endpoint and the field answer is a native vault reference:

```json
{ "source": "vault", "provider": "easy", "id": "item-id" }
```

The reference is neither plaintext nor a redemption token, and it is not auto-consumed. Trusted server-side setup tools (`providers`, `voice_setup`, `connections`) accept it directly. Agent-controlled CLI use goes through the `vault:{item-id}` command form via `player-one-vault` (see the `vault-use` skill); generated Flowdown artefacts use `rt.credentials`. Capture tickets expire after `VAULT_CAPTURE_TTL_MS` (2 minutes, `runtime/src/vault/capture.ts`). Secret fields also suppress browser password-manager fill and save prompts unless `disablePasswordManager: false` is set.

**Superseded, kept as history.** The original 2026-04 design returned an opaque `vault:` token that the agent resolved itself by calling the registered `vault_resolve` tool (or `POST /__jobs__/vault/resolve`), with entries expiring after 2 minutes. That is retired:

- `vault_resolve` and `vault_resolve_named` are **no longer registered agent tools**. `plugin/src/vault.ts` states plaintext resolution is an internal trusted-component operation; both names sit in the `NEVER_ALIASABLE` hard floor in `runtime/src/agents/tools/dynamic/alias-targets.ts`, so they cannot be reached via a dynamic-tool alias either.
- The in-memory vault's own TTL is now `DEFAULT_TTL_MS` = 1 hour for non-owner and sandbox callers, and 24 hours for owner agents. The 24h owner window replaced an original 15-minute one after it expired mid-flow during a long multi-step setup run on 2026-05-13.

Cross-check the vault side of this against an internal note, [[vault-ui]], an internal note and [[vault-secret-recovery]] before relying on it; this doc only tracks the `user_prompt` end of the contract.

## Persistent credentials

`secret` fields can include `persist: { name, title?, description?, kind?, tags?, aliases?, default? }`. When set and ticked ("Save permanently" in the UI), the value goes to the **encrypted durable Player One vault** and the response carries a `persisted` block alongside `answers`, with `ref` and `secretRef` both holding the native vault reference. `name` must match `USER_PROMPT_CREDENTIAL_NAME_RE` = `/^[a-z0-9][a-z0-9._-]{0,127}$/i`; use a stable slug-style identifier.

Long-lived service credentials and secure notes MUST include `persist`, with searchable title, description, kind, tags and aliases so authorised agents can find the item later via `oc_vault`. Skip persistence only for genuinely short-lived values such as an OTP; the temporary item still expires without exposing its value.

Three invariants hold on a saved name (`runtime/src/vault/user-prompt-vault.ts`, hardened 2026-10-07 under ui-cards DECISIONS 39, no compatibility shim):

- **The first owner keeps the name.** The source id is `user-prompt:project:<project>:<name>` (or `user-prompt:<name>` outside a project), and a capture rotates the existing item only when its principal is the item's recorded `creator`: an eligible agent rotates the items it created in that project, an operator capture (no agent on the ticket) rotates operator-created items, and an agent that cannot hold vault items (sandboxed, passthrough, remote) can create under the operator but never rotate. Anything else is a `VaultCredentialNameOwnedError`, answered by both capture routes as 409 `name_owned` with the owner named. The agent-import route (`exec` `vaultImport`, `oc_vault generate`) shares the check, and its source id embeds the agent so it never collides with a user_prompt name.
- **A rotation keeps the kind.** The module keeps the existing kind and refuses an explicit different one (`VaultCredentialKindChangeError`, 409 `kind_change` on capture, `invalid_request` reason `kind_change` on generate); `defaultKind` is what a NEW item gets when none is named (secret-text for a capture, api-key for generate). The service denies a non-operator kind change on `replaceItem` and `updateItemMetadata` as `kind_change_denied`; the operator keeps it because the connection flows turn a credential bundle into an OAuth bundle in place.
- **A captured secret is never model-readable, whatever its kind.** `isModelReadableVaultItem` (`runtime/src/vault/service.ts`) is the one read decision: a secure-note that is not a user_prompt capture (`isUserPromptCapturedVaultItem`, `runtime/src/vault/provenance.ts`, the `user-prompt` provenance source). A captured secure-note gets its owner the same use-only grant as a credential, `getItem`/`checkItemAccess` read deny it as `captured_write_only` even against a stray read row, read cannot be granted or requested on it, and the provenance marker is kept for life (`capture_marker_required` on an edit that drops it). Pinned path by path in `runtime/src/vault/user-prompt-vault.test.ts` ("every read path, pinned for a captured secret").

**Superseded, kept as history.** The 2026-04-29 implementation wrote the value as a plaintext file under `~/.openclaw/credentials/user-prompt/<name>` with atomic writes, and durable reads went through `vault_resolve_named({ action: "read", name })`. `runtime/src/vault/user-prompt-credentials.ts` now carries an explicit legacy banner: new writes go to the encrypted vault, the helpers only retain the old read contract while the compatibility bridge mirrors existing files, and no new runtime callers of `saveUserPromptCredential` should be added.

The in-memory vault remains a transcript-redaction bridge with a TTL. Do not extend `vault.ts` into a durable credential store.

### Handling an expired reference

If a trusted setup tool reports the item expired or is missing, re-issue the same secret field with a brief note and continue. Search for a durable item first when the user previously saved it. Never recover by asking for plain chat text or by restoring an environment variable or credential file.

## Markdown descriptions and auto-submit

Form-level and field-level descriptions render as Markdown with GFM and line breaks. Skills should use Markdown links rather than bare URLs.

Single-field prompts auto-submit when the user's interaction is the complete answer: `confirm`, and `choice` with no default and no custom option. Keep Submit when a default needs confirmation (`default` set) or custom text may be typed (`allowCustom: true`).

## Secret masking in UI

Pattern-based `maskSecrets()` now lives in `ui/src/components/assistant-ui/thread/utils.ts` (originally in `thread.tsx`), called from `activity.tsx` and `smart-text.tsx`. It runs regex patterns against all rendered tool args, tool results, reasoning blocks, and assistant text. Patterns cover: OpenAI `sk-*`, GitHub `ghp_/gho_*`, GitLab `glpat-*`, Slack `xox*`, Bearer tokens, `vault:` tokens, `XXXX-XXXX-XXXX-XXXX` format keys, and 32+ char alphanumeric strings. No state or tracking -- pure regex, single pass per render. Chosen over tracking-based masking (no scaling issues, catches secrets from any source).

## Skills

- `nano-agent-security` (force-loaded via the `SECURITY` baseline in `runtime/src/agents/prompt-config/config.ts`) -- hard rule: never ask for secrets in plain text. Non-sandbox agents only; sandboxed agents get the dedicated `SANDBOX_FORCE` kernel set instead and do not inherit it. Renamed from `agent-security` on 2026-07-01 (the old name is listed in `DEPRECATED_FORCE_LOADED_SKILLS`).
- `user-prompt` (hinted, `COMMON_HINTS`) -- full schema reference, examples, and since 2026-07-17 the "Check the current channel first" decision guide. Main and coordinator keep it as a hint; it was stripped from default worker hints via `DEPRECATED_HINTED_SKILLS` because workers reach it through their force-loaded router layer.
- `channel-telegram` -- owns the `oc_message` button recipe and the cron rule. Auto-force-loaded when the inbound sessionKey is bound to the `telegram` gateway channel.
- `nano-main-router` (force-loaded into main every turn) -- carries the native-control-first routing rule.
- **Superseded 2026-04-16:** `agent-core` and its one-liner trigger "Use `user_prompt` for all user input". `agent-core` was split into the `nano-*` skills (listed in `DEPRECATED_FORCE_LOADED_SKILLS`), and the absolute wording was replaced on 2026-07-17 by the native-control-first rule in `nano-main-router`.

## Key decisions

- Skip on paginated forms advances to the next question, not the whole form
- Secret masking shows 6 stars regardless of actual value length
- The security skill is force-loaded (not hinted) because secrets in plain text is a hard boundary
- `text` fields are the standard for labelled fixed-meaning string inputs; `key-value` is for arbitrary user-defined keys only
- Description fields should render Markdown on rich chat-embedded UI
- Avoid redundant Submit buttons when a click already commits a complete answer
- The channel skill, not `user-prompt`, owns each channel's native control payload -- one place to correct when a provider changes its contract
- Native controls win for short one-tap confirmations and choices; `user_prompt` wins for form semantics. Secrets are never routed to a native control regardless
- A scheduled prompt must spell out the button requirement and payload shape; "send a Telegram message" alone silently degrades to plain text

## History
- 2026-10-08: Retired (ruling 48, lane cards-retire-user-prompt). The tool, its schema, skill, alias, verbatim composer, parity suite and `user-prompt` template are gone; history renders read-only and the old marker is still read. See "What replaced it" above.
- 2026-04-07: Created. Full tool with 6 field types, vault, skills, UI component.
- 2026-04-07: vault_resolve tool added; pattern-based secret masking in UI; code and file-upload field types removed (5 field types); bug fixes (secret init, React remount state loss); skill wording updates.
- 2026-04-16: `agent-core` split into the `nano-*` skills, retiring its "user_prompt for all user input" one-liner's home.
- 2026-04-29: Persistent credential storage added for `secret` fields via `persist`; `vault_resolve_named` added for durable reads/lists/deletes.
- 2026-05-07: Markdown descriptions and auto-submit for single-click confirm/choice prompts added.
- 2026-05-11: `text` field type added; key-value abuse for fixed labelled strings explicitly banned.
- 2026-05-13: Owner-agent in-memory vault TTL raised to 24h after a 15-minute window expired mid-flow.
- 2026-07-01: `agent-security` renamed `nano-agent-security`.
- 2026-07-17: Channel-native input routing landed. `nano-main-router` now prefers a fitting native channel control over `user_prompt`; `channel-telegram` owns the `oc_message` inline-button recipe (nested `buttons`, `text` + `callback_data`, styles `success`/`primary`/`danger`, 64-char callback cap) and the cron rule that saved prompts must require buttons explicitly. Detail in an internal note.
- 2026-10-07: Vault hardening (ui-cards lane cards-vault-hardening, DECISIONS 39): the first owner keeps a saved name, a rotation keeps the kind, and a captured secret is never model-readable whatever its kind. Fixed outright, no compatibility shim; old captures are expired. Detail in the inbox note an internal note.
- 2026-07-24: Reconciled the secret sections and file paths against the tree. `vault_resolve` / `vault_resolve_named` are no longer agent tools and the `~/.openclaw/credentials/user-prompt/` file store is legacy; the current answer shape is a native vault reference `{source,provider,id}`. Both prior mechanisms retained above as labelled history. Corrected registration (`register-agent-tools.ts`, `agent-tool-groups.ts`) and UI paths (`AssistantMessage.tsx`, `thread/utils.ts`) after the plugin and thread modularisations.

## Required fields, comments and Vault references

Required fields are complete only when they contain a real value. Text and secret fields require non-whitespace content, choice fields require a selection, multi-choice fields require at least one selection, confirmations require a boolean and key-value fields require at least one non-empty value. The same completeness function owns navigation, button state and final submission.

Agent-created forms include an optional free-text comments or other-details field when fixed questions may not capture useful nuance. In multi-question presentation, the current field label is the panel heading, its helper text follows immediately, and the form introduction appears only on the first question.

Secure answers return a Vault reference, not credential text. Gateway discovery and `player-one-vault` accept the canonical `vault:{item-id}` form and a complete UUID-shaped `vault:<uuid>` compatibility alias only inside an explicit `player-one-vault` command. Malformed, suffixed or partial lookalikes remain ordinary text. Gateway and native helper changes to this parsing contract deploy together. See an internal note and an internal note.
