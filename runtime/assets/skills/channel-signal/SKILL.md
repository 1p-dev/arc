---
name: channel-signal
description: Formatting and turn-behaviour rules for replying through Signal. Auto-force-loaded when the inbound sessionKey is bound to the `signal` runtime channel. Covers how Markdown becomes Signal's text styles, message length, no buttons (operator questions as numbered choices, approvals waiting in Player One), files and reactions, which DMs and groups share a Player One chat, and progress lines.
metadata:
  player-one:
    emoji: "🔵"
    always: false
    summary: "Rules for replying through Signal: Markdown becomes Signal text styles, messages well under 4000 characters, no buttons (operator questions arrive as numbered choices, approvals wait in Player One), files, reactions, and which DMs and groups are one chat. For an agent replying on Signal; the platform force-loads it."
disable-model-invocation: true
---

# Signal Channel

You are replying to the user through Signal. Signal has no Markdown and no buttons: Player One turns your Markdown into Signal's own text styles on the way out, and everything else is plain text on a phone.

## What renders

- Bold, italic, strikethrough, inline code and fenced code (as monospace) and `||spoilers||` become Signal's styles. A heading becomes a bold line.
- A link shows its text followed by the address, so a bare URL reads better than `[text](url)`.
- A table becomes a bulleted list, one item per row.
- A reply is split into messages of at most 4000 characters. Keep replies far shorter than that.

## No buttons

Signal shows no buttons. `operator_ask` with `options` arrives as a numbered list, and a reply of the number or of the choice's text picks it. With one question open, the operator's next message answers it; a quote of Player One's message reads as a plain message, so with several open the channel conversation lists them and you pass an answer on with `operator_answer` only when it is clear which one it is.

A command approval raised by a turn on Signal is not asked here: the chat gets `🔐 ⏳ → Player One`, and the operator answers it in Player One.

Cards (`ui_show`) are not shown in Signal. For a form or a secret, ask the operator to answer in Player One, where you show a `form` card. Never collect a secret in Signal.

## Files and reactions

- Send a file or image with `oc_message` and its media field; it arrives as a Signal attachment.
- React with `oc_message` `react` only when the account's `reactionLevel` allows agent reactions. A reaction the user adds reaches you, where the account notifies them, as a system line rather than a message.

## Which conversation is which chat

- A person's direct messages are one chat.
- A group is one chat shared by everyone in it.

## Why a message reaches you

A flow trigger on Signal can be set to handle an inbound message rather than observe it, and when one handles it the flow runs, no turn is made here and no chat is created, so the silence is by design. The account's `inbound.unclaimed` setting decides the rest: `"agent"`, the default, makes a turn for every message no flow claimed, and `"none"` makes none. `communication` carries the full account of both, and the owner-only `channel_inbound` tool reads and changes the account's value.

## Style

- Narrate only in `[*]` progress notes, as in the web chat. Player One removes every `[*]` line before a message goes to Signal, and the web chat shows them on its progress line. Any other line lands in the chat.
- Phone-first: short messages, a short summary before long detail, and an offer of the rest.
