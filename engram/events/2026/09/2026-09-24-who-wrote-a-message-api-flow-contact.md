> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Who wrote a message: /v1 apps, flows, and the contact on each A2A row (#772, #770)

Lane `{attr}` of the 2026-09-20 A2A round, branch `lane/attribution-fixes`, 2026-09-24. Three changes, one theme: a user-role row that is not the operator's must say whose it is, to the model and in the chat, decided from provenance and never from text.

## One owner for the tags

`runtime/src/sessions/remote-author.ts` owns every "who said this" tag: the peer and harness tags, the owner's `[owner, private]`, and now the two local sources that are not a person. `sessions/input-provenance.ts` reads them (`readHttpApiSourceChannel`, `readFlowInputSource`, and `localSourceModelMarker`, the one reader the annotator and the history formatter share). `REMOTE_AUTHOR_MARKER_LINE` recognises all of them, so the annotator never marks twice and the prose stripper removes a copied tag. The UI copy of the channel names is `ui/src/lib/localSources.ts`, pinned against the runtime file by `ui/src/test/local-source-rows.test.tsx`.

## #772: an app on /v1 with the shared token

- Who can call /v1: the shared gateway token (the operator's installation credential; session-key header used verbatim), the local-runtime capability (pinned to its agent and chat, non-owner), and on completions a telephony line key (the resolver picks the chat, non-owner). No `ek_` key reaches /v1: model keys go to `/proxy/openai/v1`, MCP keys to `/mcp`. `docs/technical/architecture/README.md` said /v1 took API keys; corrected.
- The fix (`gateway/http-api-provenance.ts`): every shared-token turn on either endpoint carries `{ kind: "external_user", sourceChannel: "openai-http" | "openresponses-http" }`. `external_user` because every reader already treated a /v1 row with no provenance as a person at a surface, so only the label moves. Tag `[an app via the API, not typed by the operator]`; chat label "An app via the API".
- THE EXCEPTION IS THE OPERATOR'S VOICE. The voice tunnel (`voice/tunnel.ts`) proxies the voice bot to `/v1/chat/completions` on loopback with the shared token and the key of the chat the VoiceOrb started the call in. A chat with a live call in the voice registry (`hasActiveVoiceCall`) keeps no provenance, i.e. the operator's words. Never decided from the `x-player-one-routing-surface: voice` header: any caller can send it.
- Operator ruling via `{a80}`: attribution only. No reach restriction (the token already reaches `chat.send` over the WebSocket, so a 403 on /v1 is no boundary and would break integrations that continue a chosen chat), no API keys on /v1. `senderIsOwner` stays true.
- Against `inputProvenanceAllowsCommands` (#773): an app is not a peer, so it answers true as before. The endpoints never parse inline directives anyway (`parseInlineDirectives: false`); pi's own slash layer (`/skill:` expansion at the start of a prompt) stays on for /v1 exactly as before this change.

## #770: a flow's message

- `injectMessageIntoSession` (`gateway/player-one-registrations/flowRuntimeGateway.ts`, both callers: `flow.runtime.injectIntoSession` and `ask_human` with `deliver: "inject"`) now delivers `{ kind: "internal_system", sourceChannel: "flow", flow: { name, runId } }`. The `flow` block is on the wire schema (`InputProvenanceSchema`, `additionalProperties: false`), because the durable queue's dispatch re-enters the `agent` method and is validated there; normalised only on `internal_system`.
- Authority is unchanged: the `agent` method used to DEFAULT the row to `external_user` (not a declaration), so the session stamp was inherited; a declared `internal_system` is not an external user either.
- TRAP: several readers treat `internal_system` user rows as bookkeeping. Two would have broken a flow's turn and are fixed to keep a flow row as the turn: the model-fallback continuation (`isActionableTurnInput`, which only counts an `internal_system` row with an `idempotencyKey`, and a delivered user message carries `clientMessageId`, not `idempotencyKey`), and the history formatter (hid it as a `System` row). Left as platform input on purpose: titles and previews, the external-user activity index, and the unattended-promise guard's evidence reset.
- A flow message that joins a running turn is steered as source `user`; `formatMidTurnSteerText` reads the flow from its provenance and says a flow sent it (`MID_TURN_FLOW_HEADER` plus the tag), never "the user sent this". The mid-turn projection carries the provenance, so the chat draws it as the flow's too.

## The contact on each A2A row

- `TeamChatRemoteAuthor.contactId?`, written by the ingress onto the delivered row from the speaker's resolved contact (never sent by a peer; the author block never crosses the wire). `RemoteAuthorSchema` names it. `participantAuthor` puts it on the agent's own send's `remoteRecipient` too.
- Resolver (`a2a/conversation/speaker-label.ts`): a participant entry with the row's contact on the same connection is its speaker; otherwise today's kind, name and connection match. A contact the chat has no entry for is not trusted on the row's word.
- UI: `speakerContactIndex` also keys each contact by `contactSpeakerKey(contact.id)`; `lookupSpeakerContact` reads the row's contact first, the author key after. The index's exact-entries pin lists both keys now.

## Tests that pin it

`runtime/src/gateway/openai-http.attribution.test.ts` (#772, including the voice exception), `runtime/src/gateway/player-one-registrations/flow-inject-provenance.test.ts` (#770: delivery, wire schema, idle and mid-turn tag, history label), `fallback-continuation.test.ts` ("continues a turn a flow's message opened"), `speaker-label.test.ts` and `ingress.test.ts` (two same-named people on one connection), and the UI's `local-source-rows.test.tsx`, `remote-contacts.test.ts` and `a2a-shared-chat-contact-names.test.tsx`.

## Current retrieval

- [chat metadata](../../../concepts/projects/chat-metadata.md)
- [contacts directory](../../../concepts/decisions/contacts-directory.md)
- an internal note
