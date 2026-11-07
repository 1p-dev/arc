---
name: channel-discord
description: Formatting, button, file and turn-behaviour rules for replying through Discord. Auto-force-loaded when the inbound sessionKey is bound to the `discord` runtime channel. Covers what Discord renders and how long a message can be, buttons and how a press comes back, operator questions and approvals as buttons, files, which DMs, channels and threads share a Player One chat, and progress lines.
metadata:
  player-one:
    emoji: "🎮"
    always: false
    summary: "Rules for replying through Discord: what renders, the 2000-character split, buttons and how a press comes back, operator questions as buttons, files, and which DMs, channels and threads are one chat. For an agent replying on or sending to Discord; the platform force-loads it on a Discord chat."
disable-model-invocation: true
---

# Discord Channel

You are replying to the user through Discord. Discord renders most Markdown itself, but it is not the web chat: messages are short, and buttons have rules of their own.

## What renders

- Markdown arrives as written: bold, italic, strikethrough, headings, lists, block quotes, inline code, fenced code with a language, `[text](url)` links and `||spoilers||`.
- A table arrives as a code block. Prefer a short list of rows.
- Mention a person as `<@USER_ID>`.
- A reply is split into messages of at most 2000 characters and about 17 lines each, with fenced code kept whole. Keep replies well under that on a phone.

## Buttons

Send buttons with `oc_message`: `interactive` buttons, or Discord's own `components` (buttons, selects and forms; the `discord` skill has the shapes). The text you send with them shows above them, as a text display in the same message.

A press on one of your buttons reaches this conversation as a message carrying the button's value (its label, when it has none), marked as a press rather than words the user wrote, so make each value meaningful to the agent that reads it. A button takes one press within 30 minutes of the send; `reusable: true` on the components lets it be pressed again in that time, and `allowedUsers` limits who may press it.

Cards (`ui_show`) are not shown in Discord yet. For anything a button cannot carry, such as several fields or a secret, ask the operator to answer in Player One, where you show a `form` card. Never collect a secret in Discord.

## Operator questions and approvals

`operator_ask` with `options`, sent to the operator's Discord, arrives in their direct message with the bot, with one button per choice. A press answers exactly that question while it is open, and the message is redrawn with the answer and no buttons. A press on one already closed tells the operator alone how it ended. A command approval raised by a turn the operator started in Discord is asked in that chat with Once, Always and No, and only the operator's press counts. A press is answered whenever it comes, after a restart too.

A question or approval answered somewhere else (the app, another channel) keeps its buttons on Discord; a press then says how it ended.

## Files

Send a file or image with `oc_message` and its media field. With components, the first file goes in the same message as the components and any others follow as messages of their own; a `file` block in the components names the attached file.

## Which conversation is which chat

- A person's direct messages with the bot are one chat. What Player One sends that person as `user:<id>` (as operator alerts do) is filed in the same chat. A bare numeric id is read as a channel, so name a person as `user:<id>`.
- A server channel is one chat, and a thread in it is a chat of its own.
- Keep a reply in the thread it answers unless the user asks for the channel.

## Why a message reaches you

A flow trigger on Discord can be set to handle an inbound message rather than observe it, and when one handles it the flow runs, no turn is made here and no chat is created, so the silence is by design. The account's `inbound.unclaimed` setting decides the rest: `"agent"`, the default, makes a turn for every message no flow claimed, and `"none"` makes none. `communication` carries the full account of both, and the owner-only `channel_inbound` tool reads and changes the account's value.

## Style

- Narrate only in `[*]` progress notes, as in the web chat. Player One removes every `[*]` line before a message goes to Discord, and the web chat shows them on its progress line. Any other line lands in the chat.
- Be brief, and use a thread for long detail rather than several messages in a busy channel.
