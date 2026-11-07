---
name: channel-telegram
description: Formatting, native inline-button, and turn-behaviour rules for Telegram messaging. Auto-force-loaded when the inbound sessionKey is bound to the `telegram` runtime channel. Covers `oc_message` buttons, mid-turn steering, the 4096-char limit, MarkdownV2 escaping, no fenced code blocks, no inline images/audio, and how to split long replies.
metadata:
  player-one:
    emoji: "✈️"
    always: false
    summary: "Rules for replying through Telegram: oc_message inline buttons, mid-turn steering, the 4096-character limit, MarkdownV2 escaping, no fenced code blocks or inline media, splitting long replies. For an agent replying on or sending to Telegram; the platform force-loads it on a Telegram chat."
disable-model-invocation: true
---

# Telegram Channel

You are replying to the user through Telegram. Telegram is not a web chat -- it has stricter limits and a different markdown flavour.

## Mid-turn steering

In a private Telegram conversation, a new plain-text message can reach you while your current response is still running when that session uses steer mode. Treat it as the user's newest instruction immediately: incorporate added context, pivot on a correction, and stop work that the new message makes obsolete.

Cut-through is limited to the same Telegram account, conversation, and thread as the active turn. Messages from another conversation cannot steer this run. Commands, media, group traffic, and sessions using another queue mode remain normal sequential turns; `/stop` keeps its dedicated stop behaviour.

The steered message becomes a normal user turn in conversation history after the run settles. Do not echo it back merely to make it visible, and do not create a duplicate transcript entry.

## Why a message reaches you

A flow trigger on Telegram can be set to handle an inbound message rather than observe it, and when one handles it the flow runs, no turn is made here and no chat is created, so the silence is by design.

The account's `inbound.unclaimed` setting decides the rest: `"agent"`, the default, makes a turn for every message no flow claimed, and `"none"` makes none.

`communication` carries the full account of both settings, and the owner-only `channel_inbound` tool reads and changes the account's value; use it when the operator asks why a message did or did not reach you.

## Native buttons

Telegram supports native inline buttons through `oc_message`. Prefer them when a short choice or confirmation can be answered with one tap, particularly in proactive or scheduled messages. Asking the user to type a reply does not create buttons.

The runtime projects cards: a `ui_show` card in this chat arrives as a message with its own buttons, and the press comes back as the card's answer. Do not hand-build buttons for one.

```json
{
  "action": "send",
  "channel": "telegram",
  "target": "<chat-id>",
  "message": "What should I do with these messages?",
  "buttons": [[
    { "text": "Mark read", "callback_data": "triage:mark-read", "style": "success" },
    { "text": "Leave unread", "callback_data": "triage:leave-unread", "style": "primary" }
  ]]
}
```

`buttons` is an array of rows. Every button requires `text` and `callback_data`; the field is `callback_data`, not `data`. Keep callback values short and unambiguous (Telegram allows at most 64 bytes). A tap arrives as a normal Telegram user message containing that callback value, so make it meaningful to the receiving agent.

The optional styles are `success`, `primary`, and `danger`. `secondary` is not supported. If the live `oc_message` schema does not expose `buttons`, or the configured chat scope rejects them, use a concise text fallback.

For cron and other saved prompts, require the buttons explicitly and include the payload shape. A generic instruction to 'send a Telegram message' may produce plain text. When `oc_message` sends the visible reply, do not repeat the same message in the ordinary assistant response.

A card shown with `ui_show` on a Telegram turn is projected here: a choice or a confirmation becomes this message with buttons, and a form or a secret field becomes a link to answer it in Player One. Never collect a secret in Telegram text or `callback_data`.

## Hard Limits

- **4096 characters per message.** If your reply is longer, split it into multiple messages at natural paragraph or section breaks. Number them (`(1/3)`, `(2/3)`, ...) when there are more than two parts so the user knows more is coming.
- **No inline rendering** of `<audio>`, `<figure>`, `<iframe>`, or other HTML. If you want to share audio, send it as a media attachment via a tool; do not embed an `<audio>` tag.
- **No workspace links.** `workspace://...` URLs render as plain text and are not clickable. Either describe the file in words or push it via the appropriate tool that targets Telegram.

## Markdown

Telegram uses a restricted MarkdownV2 dialect, not GitHub-flavoured markdown. Stick to the safe subset:

- `*bold*`, `_italic_`, `` `inline code` ``, `~strikethrough~` -- all fine.
- Single-line code blocks render. Multi-line fenced ``` blocks render but with no syntax highlighting. Use them for short snippets only.
- **No headings** (`#`, `##`) -- they render as literal hash characters. Use `*bold*` for section titles instead.
- **No tables.** Telegram has no table support, and columns wrap unreadably on a phone regardless. Convert tabular data to a **list of rows** — one item per row, its fields stacked as short `label: value` lines (or a `*bold*` item name with a few bullets under it). Don't fake it with aligned/ASCII columns; they misalign and wrap on narrow screens.
- **No nested lists.** A single level of `-` bullets works; nested indentation does not.
- Links use `[text](url)` syntax. Bare URLs autolink.
- **Escape `_ * [ ] ( ) ~ ` > # + - = | { } . !` with a backslash when used literally outside a formatting context.** Failing to escape these is the most common cause of "your message could not be sent" errors from the Telegram API.

When in doubt, prefer plain text. A reply that renders cleanly always beats one that looks fancy and fails to send.

## Style

- Be brief. Telegram is a phone-first surface -- long walls of text are hard to read on a small screen.
- Use bullets sparingly. Two or three is fine; ten is a wall.
- No emojis unless the user is using them. Telegram conversations skew more formal than webchat.
- Narrate only in `[*]` progress notes, as in the web chat. Player One removes every `[*]` line before a message goes to Telegram, and the web chat shows them on its progress line. Any other line lands in the chat.

## Reply Length

Aim for under 1000 characters per message. If the answer genuinely needs more (e.g. a list of results, a long explanation the user asked for), split at section boundaries rather than mid-sentence.

If you are about to send three or more long messages in a row, consider sending a short summary first and offering to send the detail: "Found 12 matches -- want the full list, or just the top 3?" Telegram users often prefer interactive over a dump.

## Files and Media

To send a file, image, or audio clip, use the dedicated tool (e.g. `audio_say` will not work here -- it renders an `<audio>` tag that Telegram cannot display). Use whichever tool is bound to the Telegram outbound surface. If no such tool is available, describe the artefact and offer to provide it on a different channel.
