---
date: 2026-09-24
topic: team chat display (show / compact / hide), operator card, team_chat_display tool, #809
---

> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# How chats draw messages between agents is the operator's setting, and any agent can change it

Issue #809: an operator told their main agent about a hundred times not to show the agents' messages to each other in their chat, and they kept showing. The agent's own account was right: every teammate message arrives with a route telling it to answer with `teammate send`, the answer is a card too, and the inbound etiquette promised "I and anyone watching this chat will see that message". The operator's rule and the route pulled against each other, so the agent apologised, promised and invented workarounds (steering jobs through records instead of replying). The cause was platform rendering, which no agent controls. Lane {tcd}, branch `lane/team-chat-display`.

## What is true now

- **Three modes, default `show`** (operator correction via {a80}: nothing changes until an agent or the operator picks another mode). One vocabulary, `runtime/src/infra/team-chat-display.ts` (`TEAM_CHAT_DISPLAY_MODES`, `DEFAULT_TEAM_CHAT_DISPLAY`, `checkTeamChatDisplayMode`, refusal `invalid_display_mode`). The UI copy is `ui/src/lib/team-chat-display.ts`, pinned by `platform-tests/unit/team-chat-display-parity.test.ts`.
- **Stored on the operator card**: a `teamChatDisplay` column on `contacts`, the card only (like `timezone` and `language`), null means `show`, an unknown stored word reads as `show`. Written through `updateContact`, so it survives restarts, is the same in every project, needs no config write (no gateway reload) and emits `contacts.changed` for the card. `contacts.update { teamChatDisplay }` takes it (null or "" clears). `contacts.operator.get` answers it as a top-level `teamChatDisplay`, deliberately NOT inside `identity`, which other instances are told.
- **The tool is `team_chat_display`** (`runtime/src/agents/tools/team-chat-display.ts`): no `mode` reads it (`{ mode, default }`), `mode` sets it (`{ mode, previous }`). A tool of its own, not an action on `teammate`, because `teammate` is not on every agent: a sandboxed agent has none (and putting it on the jail floor would give jailed agents a route to message local agents), and an exclusive `tools.allow` keeps it only when listed. `operator_notify`, the one tool every agent has, is a one-way alert with a required message.
- **Who reaches it**: every ordinary role through `TOOLS_ANY_ACTIVE` (hinted, loaded on demand with `tools_load`), the `SUPPORT_TOOLS` group, and the jail floor (`SANDBOX_BUILTINS`, mirrored in `JAIL_FLOOR`; force-loaded for jailed agents, which have no loader). It is **owner-only** (`ownerOnly: true` plus the `OWNER_ONLY_TOOL_NAME_FALLBACKS` seed), so a turn somebody other than the operator is driving never sees it: a stranger on a sandboxed agent's public channel, a remote A2A peer (never the owner, `agents/session-owner-authority.ts`), a public-link visitor. Public links also leave it off by allow-list: a new fourth list, `OPERATOR_ONLY_FLOOR_TOOLS` in `agents/tools/policy/turn-allow-list.ts`, never restored by the publication switch. The operator's own chat with any agent, sandboxed included, is an owner turn.
- **Live**: the UI's `OperatorIdentityProvider` (`ui/src/contexts/OperatorIdentityContext.tsx`) already re-reads the card on `contacts.changed` naming it; it now also keeps `teamChatDisplay` from that read and exposes `useOperatorTeamChatDisplay()` (`mode`, `setMode`). No new event.
- **Drawing** (`ui/src/components/chat/TeamChatRuns.tsx`): `TeamChatRunsProvider` wraps the thread body in `Thread.tsx`, reads the messages once and builds runs; each row goes through `TeamChatFold`. A run is consecutive rows of kind `card` (a first-class `teamChat` record, either direction) and `step` (the chat's own agent replying with only `teammate` calls and thinking, not while running); `quiet` rows (bare `NO_REPLY`, the old announce-step nudge) sit inside without ending it; anything else ends it. A run needs at least one card. It is keyed by its first row id, so a later card extends the same line and keeps it open or closed. Compact: one line, "dev-host ↔ Rex · 3 messages", the chat's own agent first, opens on a tap. Hide: an icon and the count (`data-team-chat-run="hide"`), which opens the run the same way so a stuck helper stays discoverable. The head renders inside `MessagePrimitive.Root` so the thread can still find the message by id.
- **Where it applies**: the operator's own chats only. A `:subagent:` chat is the team conversation itself and a hosted `agent:<id>:a2a:<digest>` chat (or any chat under `useHostedChat`) is a conversation with the other side; both always show every card.
- **Rows with only the older `interSession` provenance are never folded**: that path also carries task completions, gateway restarts and other marker cards that are not a conversation.
- **Manual control**: the chat's more menu (`ChatHeaderControls.tsx`) shows "Team messages, all chats" with Show / Compact / Hide radio items, only in a chat where the setting applies and the thread has a team card (the same precedent as the subagent option, which is absent from ordinary chats).
- **Prompt**: the rationed etiquette sentence in `buildTeamChatInboundSystemContext` now reads "How your reply shows is the operator's display setting, so never repeat or announce it as ordinary assistant text." (115 bytes, the same as the promise it replaced; the route line is unchanged). The `teammate` description says "How sends show is the operator's team_chat_display setting; never narrate, repeat or announce one." (98 bytes, was 100). The behaviour rule lives once in `nano-team` (base prompt, every non-sandboxed agent): set `team_chat_display` when the operator wants to see less or more, keep answering with `teammate` send in every mode, never apologise, stop replying or reroute work to hide them (312 bytes; body 1,427 of its 1,500-byte cap). `nano-narration` and `nano-delegate` no longer promise the operator sees every card; `delegate`, `operator-notes` and `player-one-ui` describe the setting.

## Gotchas met

- `oxfmt` refuses paths containing `..`; pass absolute paths for `platform-tests/` files. It also reformats pre-existing lines in platform test files (import order, list indentation), so restore those files and reapply only your edits.
- `platform-tests/unit/agent-tool-allowlist-reader.test.ts` and `sandbox-provisioned-tools-parity.test.ts` import `player-one/plugin-sdk/*`, which needs `runtime/dist`: in a lane worktree, symlink the main clone's `runtime/dist` for the run and remove it after (gitignored).
- A UI test harness that mocks `useGateway` must return ONE object for the life of the file: `OperatorIdentityProvider` re-reads the card whenever its gateway changes, so a fresh object per render loops until the test times out.
- The refusal census (`tool-refusal.platform-codes.test.ts`) resolves indirect codes by the expression passed, so name the check variable (`modeCheck.code`) and register it in `RESOLVED_INDIRECT`.

## Not done, on purpose

- No per-chat override. It would be cheap: a session-index field read by the same `TeamChatRunsProvider` before the operator's mode. The ask was instance-wide.
- No control on the Contacts page's operator card; the setting lives where chat display options live (the chat's more menu), and the agents set it.
- A hand-written exclusive `tools.allow` must list `team_chat_display` to get it (as with `teammate`); there is no visibility-floor predicate forcing it.
- No live check: this round's box rule forbids instances and browsers.

## Current retrieval

- an internal note
- [chat header controls](../../../concepts/projects/chat-header-controls.md)
- [chat rendering and audio](../../../concepts/projects/chat-rendering-and-audio.md)
- [contacts directory](../../../concepts/decisions/contacts-directory.md)
- [react memo props](../../../concepts/problems/react-memo-props.md)
