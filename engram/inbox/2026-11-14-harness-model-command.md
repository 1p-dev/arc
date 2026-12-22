---
date: 2026-11-14
kind: decision
tags: [mcp, harness, model, pin, scope, mcp.model, chat_send, slash-command, directive, untrusted, system-entry]
topic: A harness key with mcp.model pins its own chat's model with a lone /model message
---

# Harness /model command (2026-11-14, for 4.0.29)

Frank's ask, relayed through Sidekick: a `/model anthropic/claude-sonnet-5-5` sent over the Player One MCP was stored as fenced untrusted text and did nothing, so a trusted contact could not pin a chat's model when the operator wanted it to (Main's ChatGPT was rate-limited and nothing else was routable).

## The rule

A harness message that is ONLY `/model <provider/model>`, or `/model` to read the pin, is answered at the harness door (`gateway/server-methods/chat-send-harness-model.ts`, called from `deliverHarnessMessage`) before anything is queued. It acts only when all of these hold:

- the key carries the scope `mcp.model` (off by default, needs `mcp.chat`; "Change a chat's model" on the key form and the MCP page). It is `mcp.model` and not `chat.model` because a key with any `mcp.*` scope carries only `mcp.*` scopes.
- the chat is the harness's own: it started it (`startedBy`, set by `sessions.create`) or it is its `mcp` channel chat with an agent (`gateway/harness-chat-ownership.ts`, the two kinds the inbox reads; the inbox now builds the channel key from the same function). A chat the key only posted into is not its own.
- the chat is not public (`isPublicChat`) and its row origin is not a stranger's (`originOfSessionRow`). Today only helper chats carry the stamp, so ownership does the real work.

Everything else a harness sends, including `/model` inside other text and every other directive, is still plain text.

## The pin and the line

- The pin is `sessions.patch` through `callGateway` as the operator's picker makes it, with no `initiatedBy`, so the agent-only arms (not-routable approval, catalogue, provider connected) do not apply: a pin may choose a not-routable model. The catalogue and the account check are made by the door first, so an unknown model or an unconnected provider is refused by name instead of left as a pin every run sets aside. Only an exact `provider/model` matches; a bare id is refused.
- One `harness-model` system entry is the visible line ("Model set to ... for this chat." or why not), drawn by a card branch in `thread/cards.tsx` (never a catch-all system-notice). The same sentence comes back from `chat_send` with status `handled`. The line names a model only by the catalogue's spelling and never echoes the harness's own words.
- The line is drawn only in a chat the harness owns. A refusal about another chat (or a public one) is told to the harness in the tool answer alone, so a key never writes a runtime-styled line into a chat it does not own. This was the one finding of the independent review.

## Known limits

- A resend of the same `id` re-applies the pin (only the line is deduped). Small, and only on a chat the key owns.
- Harness skill is 2.2.0 (the pin test and the UI copy moved with it).
