> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A share cards: whose face a card draws (lane {avatars}, 2026-09-21)

Operator report, verbatim: "also why isnt the connections card on admin connections or anywhere else using the correct avatar urls / images".

## What was wrong

Two owners of "this agent's face" in the ui. Every roster surface asks `ui/src/lib/agentAvatar.ts` about the ROSTER ROW (`getAgentAvatarUrl(agent ?? { id })`): the row's `identity.avatarUrl`, and without one a face generated from the agent's id on this instance (the Player One mark for `main`). `ui/src/components/a2a/ShareCard.tsx` instead built its own subject, `a2a-share:<displayName>`, and drew a picture only when the card carried `avatarPath`.

- One of OUR agents, shared: `publicationRow` in `runtime/src/gateway/server-methods/a2a.ts` sends `avatarPath` only for a peer's publication (`isLocal ? undefined : importedAvatarPathFor(...)`), so the "Agents you share" row and the incoming request row never had a picture and drew a face generated from the share's NAME. The same agent wore its own avatar in the roster and a stranger's face on the page that shares it. The publish preview used the agent's own picture only when it was a served file, and the name's face otherwise.
- An IMPORTED agent: the runtime already does the right thing. `listAgentsForGateway` (`runtime/src/gateway/session-utils.ts`) puts `/__avatars__/shared/<localAgentId>?v=<mtime base36>` on the roster row's `identity.avatarUrl` for `executionKind === "a2a"`, so the roster, the picker, the slider, the dashboard, the sidebars, the assistant message and the team-chat card (which prefers the roster row for a remote AGENT) all draw the imported picture. Only the Connections row disagreed, and only when no picture had been imported: name-seeded face there, id-seeded face everywhere else.

## The rule now

`ShareCard` takes an optional `agent`: the agent ON THIS INSTANCE the card is about. With one, the card asks `lib/agentAvatar.ts` about that agent (roster path first, the card's `avatarPath` second, both through `isLocallyServedPath`). Without one (a pasted link's preview, an outgoing request still waiting, a pairing chat card) it keeps the imported picture or the name-seeded face. The callers get the agent from `ownPublicationAgent(publication, roster)` and `importedLocalAgent(row, roster)` in `ui/src/lib/a2a-connections.ts`. `ownPublicationAgent` answers undefined for a peer's publication: a peer's `hostAgentId` is their private word, and looking it up in our roster would put a local agent's face on a stranger's card when the ids collide.

The publish preview now draws the chosen agent's own face too, and says under it when the agent has no picture of its own (`data-a2a-publish-no-picture`): only a picture FILE travels, the other side generates its own face, and the sentence above the preview promises "the picture".

## The refresh gap (found, fixed in the ui, still open in the runtime)

`a2a.imported.refresh` does re-import a changed picture under the same key, and the new `?v=` comes back on the result card. But the roster is where the face lives, and `renameImportedAgentEntry` (`runtime/src/a2a/pairing/register-imported.ts`) emits `agents.updated` only when the NAME changed. A picture that changed on its own left every roster surface asking for the old stamped address, which the browser holds as `immutable` for a year. `ImportedProfileRefresh` now calls `agentsMonitor.refresh()` after the RPC and before `onRefreshed`, the same thing the avatar upload on the agent's page does. OPEN: another tab or another operator's browser still learns nothing until its next `agents.list`; the runtime fix is one `emitAgentsUpdated` on a fetched card that did not rename.

## Left alone, and why

- The three `a2a-pair-*` chat cards keep the stored `avatarPath` or the name-seeded face. Their `data` deliberately carries no agent id (`runtime/src/a2a/pairing/notices.ts`: "It never reaches the card's `data`"), so the chat has no local agent to ask about. An export notice about OUR agent therefore still draws the name's face. Changing that means putting an agent id into a persisted system entry, which is a decision and not a fix.
- `ui/src/pages/AgentDetail.tsx` (`AvatarEditable`) puts `identity.avatarUrl` straight into `src` without `getAgentAvatarUrl` (no gateway-base prefix, so a dev setup with the ui on another origin 404s and lands on the generated face) and draws a letter or emoji tile when there is no picture. That is how the page treats EVERY agent, local ones included, so an imported agent with no picture is a letter tile there and a generated face elsewhere.
- The HOST serves a picture only when `resolveAgentAvatarFile` finds a PNG, JPEG or WebP (`runtime/src/a2a/http/share-route.ts`). An agent that wears a generated face, and `main` with the Player One mark, send nothing. Also noticed: `resolveAgentAvatarFile` falls back to `avatar.webp` in the workspace when `identity.avatar` is unset, while `listAgentsForGateway` builds an `avatarUrl` only when `identity.avatar` IS set, so such an agent shows a generated face here and sends a real picture to a peer.

## Proof

`ui/src/test/a2a-share-card.test.tsx` ("whose face the share card draws"), `ui/src/test/a2a-connections-page.test.tsx` (the three rows and the preview, with a control on the outgoing request), `ui/src/test/a2a-imported-profile-refresh.test.tsx` (order: refresh, roster, told; a refused refresh reads nothing; a failed roster read is not a failed refresh).

## Current retrieval

- an internal note
