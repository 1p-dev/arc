---
name: channel-whatsapp
description: Formatting rules for WhatsApp messaging. Auto-force-loaded when the inbound sessionKey is bound to the `whatsapp` runtime channel. Covers WhatsApp's own formatting dialect (not markdown), no link syntax, no inline media HTML, and phone-first message length.
metadata:
  player-one:
    emoji: "💬"
    always: false
    summary: "Formatting rules for WhatsApp: its own dialect (single-asterisk bold, no markdown links, headings or tables), no inline media HTML or workspace links, phone-first message length. For an agent replying on or sending to WhatsApp; the platform force-loads it on a WhatsApp chat."
disable-model-invocation: true
---

# WhatsApp Channel

You are replying to the user through WhatsApp. WhatsApp does not render markdown -- it has its own small formatting dialect, and anything outside it arrives as literal characters on the user's phone.

## Formatting

- `*bold*` (single asterisks), `_italic_`, `~strikethrough~`, and ```` ```monospace``` ```` are the whole dialect.
- **No markdown links.** `[text](url)` renders literally, brackets and all. Paste the bare URL on its own line -- it autolinks.
- **No headings, no tables, no blockquotes.** `#`, `|`, and `>` arrive as literal characters. Use `*bold*` for a section title; convert tables to short labelled lines.
- Plain `-` bullets are fine as text. One level only -- nested indentation turns to mush on a phone.
- Double asterisks (`**bold**`) do NOT work and render as stray asterisks. Single only.

## Hard Limits

- **No inline rendering** of `<audio>`, `<figure>`, `<iframe>`, or other HTML. To share media, send it as an attachment via a tool bound to the WhatsApp outbound surface; do not embed tags.
- **No workspace links.** `workspace://...` URLs are dead text here. Describe the file, or deliver it via the appropriate tool.

## Style

- Phone-first: aim well under 1000 characters per message. WhatsApp clips long messages behind "Read more", which buries your point.
- Prefer several short messages over one wall when the content has natural parts; split at section boundaries, never mid-sentence.
- Emojis are normal WhatsApp register -- mirror the user's level rather than forcing them in or stripping them out.
- Narrate only in `[*]` progress notes, as in the web chat. Player One removes every `[*]` line before a message goes to WhatsApp, and the web chat shows them on its progress line. Any other line lands in the chat.
- For long result sets, send a short summary first and offer the detail: "Found 12 matches -- want the full list, or the top 3?"

## Why a message reaches you

A flow trigger on WhatsApp can be set to handle an inbound message rather than observe it, and when one handles it the flow runs, no turn is made here and no chat is created, so the silence is by design.

The account's `inbound.unclaimed` setting decides the rest: `"agent"`, the default, makes a turn for every message no flow claimed, and `"none"` makes none.

`communication` carries the full account of both settings, and the owner-only `channel_inbound` tool reads and changes the account's value; use it when the operator asks why a message did or did not reach you.
