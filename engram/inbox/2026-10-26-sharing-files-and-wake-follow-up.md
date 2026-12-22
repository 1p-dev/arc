# Sharing round, files-and-wake follow-up: the chat join, rotate and end by id, the words card, the waiting-words cap

Date: 2026-10-26. Lane: files-and-wake follow-up of the sharing build round (an internal plan, log LOG.md, the lane's "Follow-up" paragraph). Branch main, commits `b91d4f4412` (alert), `8e7f10bed4`, `f3fad219ce`, `dd23210ad5`, all pushed. No deploy, no version bump.

## What landed

- The `share` tool's `ask` with a chat invite's link (one carrying `?agent=`) raises a chat ask (`linkKind: "chat"`, host and digest only, the link held in `permission-requests/share-ask-links.ts`). The approved card's apply (`sharing/files/share-request-apply.ts`) runs fold's `joinChatShare` from the chat that asked, with its agent. A jailed agent is refused before any card.
- The permission registry now hands an approved apply's `outcomeData` to `describePermissionRequestOutcome` (a fourth, optional argument). The share kind reads it by field: "Its share id is ..." after a create, and after a chat join the imported agent to send to with `teammate`. The `copy` (a link) is never read into text (L12).
- `rotate` and `end` take, by id, this chat's chat invite and a public link (`agents/tools/share/narrow.ts`); the tool resolves the id and core's `requireNarrowing` decides. `list` shows this chat's invites.
- The tool's words draw the agent's outgoing teammate card in its own chat (`agents/tools/share/words-card.ts`, `details.teamChatMessages`). The record has no `toSessionKey`, on purpose: with `fromSessionKey === toSessionKey` it would be an A2A peer-send record, and in a chat that also holds an A2A conversation the reply source (`a2a/conversation/reply-source.ts`, `readA2aPeerSendText`) would carry the share words to that peer. `remoteRecipient` names the one member reached, under its share peer id.
- `noteShareChatArrival` counts core's new byte count for words only, so the 256 KiB waiting-words cap holds and a send's announcement never fills it.

## Traps and findings

- An agent can never ask for a chat invite: the only chat that takes one is a chat another installation started, and `resolveOperatorDeviceDenial` (`agents/tools/policy/operator-devices.ts`) answers `hosted-chat` for every turn there, the operator's own included, so `askForAccess` refuses before a card. The coordinator's Q19 assumed the tool could; the lane built no `create { kind: "chat" }` and asked the coordinator.
- Core's relaxed `requireNarrowing` admits an agent-kind share's own agent, which is always jailed (public links are jail-only) and never holds `share` (`TOOLS_ANY_ACTIVE` excludes sandboxed agents). So `rotate` and `end` of a public link from the tool refuse every agent that can call them. The lane proposed writing the asking chat into the share's `askedFromSessionKey` at the approved create, which `requireNarrowing`'s session rule already reads; not built without a nod.
- The UI's `isA2aPeerSendRecord` also requires a hosted session key, so a share words card in an ordinary chat draws as "agent to agent" until `TeamChatMessageCard` draws a share `remoteRecipient` (ui-chat's).

## How it was checked

One runtime vitest batch under the test-runner lock (12 files, 133 tests), a recheck of the chat-kind files (45 tests), the import-graph guard and the SQLite write census after the commits, a three-rule mutation run (each pin failed), type-aware oxlint with `--type-check` on every touched runtime file (a planted type error was seen), the platform schema snapshot regenerated and the platform skill and registry tests, and the bundled skills index.
