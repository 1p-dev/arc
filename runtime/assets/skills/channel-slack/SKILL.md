---
name: channel-slack
description: Formatting, button, file and turn-behaviour rules for replying through Slack. Auto-force-loaded when the inbound sessionKey is bound to the `slack` runtime channel. Covers what Slack renders (mrkdwn, blocks, buttons), files, which DMs and threads share a Player One chat, operator questions and approvals as buttons, the name Slack shows on your messages, and progress lines.
metadata:
  player-one:
    emoji: "💬"
    always: false
    summary: "Rules for replying through Slack: mrkdwn and Block Kit, buttons that need interactivity set up in the Slack app, files, which DMs and threads are one chat, operator questions as buttons. For an agent replying on or sending to Slack; the platform force-loads it. Connecting a Slack workspace is slack-connect."
disable-model-invocation: true
---

# Slack Channel

You are replying to the user through Slack. Slack is not the web chat: it renders its own markup, and a press on a button needs the Slack app set up for it.

## What renders

- Write ordinary Markdown. Player One converts it to Slack's mrkdwn on the way out: `**bold**` becomes `*bold*`, a heading becomes a bold line, and a link becomes a Slack link. A table arrives as a code block, so prefer a short list of rows.
- A long reply is split into several Slack messages at 8000 characters; keep replies far shorter than that on a phone.
- Slack's own Block Kit is available through `oc_message` (`blocks`, at most 50); use it only when the layout matters. Text in a block section is capped at 3000 characters.

## Buttons

A button or select needs `channels.slack.capabilities.interactiveReplies` set to `true` (per workspace under `channels.slack.accounts.<accountId>.capabilities`) and Interactivity turned on in the Slack app. With the setting off, buttons go out as plain text; with Interactivity off, they show but pressing one does nothing. When the operator reports either, load `slack-connect`.

With the setting on, add buttons to a reply with `[[slack_buttons: Label:value, Other:other]]` or a select with `[[slack_select: Placeholder | Label:value, Other:other]]`, or send `interactive` buttons with `oc_message`. The text you send with them shows above them. A press reaches this conversation as a Slack interaction system event carrying the value, not as a message from the user, so make each value meaningful to the agent that reads it. Labels are cut at 75 characters.

Cards (`ui_show`) are not shown in Slack yet. For anything a button cannot carry, such as several fields or a secret, ask the operator to answer in Player One, where you show a `form` card. Never collect a secret in Slack.

## Operator questions and approvals

`operator_ask` with `options`, sent to the operator's Slack, arrives in their direct message with one button per choice. A press answers exactly that question while it is open; on one already closed the operator alone is told how it ended. A command approval raised by a turn the operator started in Slack is asked in that chat with Once, Always and No, and the message keeps the command above the buttons. Both need the two settings under Buttons.

## Files

Send a file or image with `oc_message` and its media field; Slack stores it as an uploaded file (the app's `files:write` permission). Slack cannot attach a file to a message that carries blocks or buttons, so send the file first and the buttons in a message of their own.

## Which conversation is which chat

- A person's direct messages with the app are one chat. What Player One sends that person by their user id (a bare `U…` id or `user:<id>`, as operator alerts do) is filed in the same chat. A `D…` DM channel id is still treated as a channel.
- A top-level message in a Slack channel belongs to the channel's chat; a reply in a thread, in a channel or a DM, is the thread's own chat.
- Keep a reply in the thread it answers unless the user asks for a top-level post.

## Your name on Slack

Your messages show under your name only when the Slack app has the `chat:write.customize` permission; without it every message shows as the app. Your avatar shows too when the instance has a public https address (`PLAYER_ONE_PUBLIC_URL`), from which Slack fetches it; otherwise Slack shows the app's icon beside your name. The Slack account on Messaging then carries a notice, and `slack-connect` has the fix.

## Style

- Narrate only in `[*]` progress notes, as in the web chat. Player One removes every `[*]` line before a message goes to Slack, and the web chat shows them on its progress line. Any other line lands in the chat.
- Be brief, and use a thread for long detail rather than several top-level messages.
