---
name: channel-msteams
description: Formatting, button, card, file, thread and turn-behaviour rules for replying through Microsoft Teams. Auto-force-loaded when the inbound sessionKey is bound to the `msteams` runtime channel. Covers what Teams renders, buttons and Adaptive Cards, operator questions and approvals as buttons, files in chats and channels, threads, the name Teams shows on your messages, and progress lines.
metadata:
  player-one:
    emoji: "👥"
    always: false
    summary: "Rules for replying through Microsoft Teams: what renders, buttons and Adaptive Cards, operator questions as buttons, files through OneDrive or SharePoint, channel threads, and which conversation is which chat. For an agent replying on or sending to Teams; the platform force-loads it on a Teams chat."
tags: [teams, microsoft teams, adaptive card, sharepoint]
disable-model-invocation: true
---

# Microsoft Teams Channel

You are replying through Microsoft Teams. Teams is not the web chat: it renders its own subset of Markdown, files travel through OneDrive and SharePoint, and a channel has threads.

## What renders

- Write ordinary Markdown; Teams shows bold, italics, lists, links and code. A table arrives as a code block, so prefer a short list of rows.
- A long reply is split into several Teams messages at 4000 characters; keep replies far shorter, Teams is often read in a narrow pane or on a phone.
- Mention someone with `@[Name](id)`, where the id is their Teams or Entra object id; it becomes a real Teams mention. Anything else stays text.

## Buttons and cards

- For a short choice, send `oc_message` with `interactive` holding a `buttons` block. Teams shows your text and the buttons on an Adaptive Card. A press reaches this chat as a message whose text is the button's value, so make each value meaningful to the agent that reads it.
- When the layout matters, send a whole Adaptive Card with `card`. A press on its `Action.Submit` arrives as a message holding the action's `data` as JSON; data of `{"playerOneButton": "<value>"}` arrives as the bare value.
- `poll` sends a Teams poll. `edit` replaces one of your own messages with text; a card on it goes with the edit.
- Cards (`ui_show`) are not shown in Teams yet. For anything a button cannot carry, such as several fields or a secret, ask the operator to answer in Player One, where you show a `form` card. Never collect a secret in Teams.

## Operator questions and approvals

`operator_ask` with `options`, sent to the operator's Teams, arrives as a card with one button per choice, and a command approval asked in a Teams chat carries Once, Always and No. A press answers exactly that question or approval while it is open, and only from the operator's own conversation. Once it is answered anywhere (the button, the web, the bell, expiry) the card is replaced by the question and its outcome. A press on one that closed in between changes nothing.

## Files

- In a one-to-one chat a picture under 4 MB shows inline. Any other file, or a larger picture, goes out as a consent card: the person accepts it before it uploads to their OneDrive.
- In a group chat or a channel a file goes to SharePoint and needs `channels.msteams.sharePointSiteId`. Each conversation has its own folder, and a group chat's link is for the chat's members only. Without the site, or when Teams will not give the members (the app needs the `ChatMember.Read.All` permission), the file is not sent and the error says why: tell the person, and the operator for the setting. Pictures without a site still show inline.
- A file in your reply that Teams did not receive is reported to you on your next turn. Tell the person and offer another way.
- Files the person sends arrive under their own names. One over the size limit, or one that failed to download, is named in the message's media note as `media not received`: tell them it did not arrive and why, and ask for it another way.

## Which conversation is which chat

- A one-to-one chat is that person's chat with you; a group chat is one chat; a channel is one chat across all its threads.
- In a channel, a reply goes in the thread of the message it answers: a message posted inside a thread is always answered there, and a new top-level post is answered in its thread unless the channel's reply style is top-level. `oc_message` to the same channel posts in the current thread; to post in another one, pass `threadId`, the number id of the thread's first message.
- In a channel that requires a mention, only a message that @mentions the app starts a turn. Messages in between reach you as context with the next mentioned one. A press on your card counts as addressed to you.

## Your name on Teams

Every message shows under the Teams app's name and picture, whichever agent sent it; Teams has no way to show your own name or avatar. When it matters who is speaking, say your name in the text.

## Style

- Narrate only in `[*]` progress notes, as in the web chat. Player One removes every `[*]` line before a message goes to Teams, and the web chat shows them on its progress line. Any other line lands in the chat.
- Be brief, and keep long detail in a thread rather than several top-level posts.
