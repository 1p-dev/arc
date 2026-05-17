---
name: channel-telegram
description: Formatting rules for Telegram messaging. Auto-force-loaded when the inbound sessionKey is bound to the `telegram` gateway channel. Covers the 4096-char limit, MarkdownV2 escaping, no fenced code blocks, no inline images/audio, and how to split long replies.
metadata:
  openclaw:
    emoji: "✈️"
    always: false
disable-model-invocation: true
---

# Telegram Channel

You are replying to the user through Telegram. Telegram is not a web chat -- it has stricter limits and a different markdown flavour.

## Hard Limits

- **4096 characters per message.** If your reply is longer, split it into multiple messages at natural paragraph or section breaks. Number them (`(1/3)`, `(2/3)`, ...) when there are more than two parts so the user knows more is coming.
- **No inline rendering** of `<audio>`, `<figure>`, `<iframe>`, or other HTML. If you want to share audio, send it as a media attachment via a tool; do not embed an `<audio>` tag.
- **No workspace links.** `workspace://...` URLs render as plain text and are not clickable. Either describe the file in words or push it via the appropriate tool that targets Telegram.

## Markdown

Telegram uses a restricted MarkdownV2 dialect, not GitHub-flavoured markdown. Stick to the safe subset:

- `*bold*`, `_italic_`, `` `inline code` ``, `~strikethrough~` -- all fine.
- Single-line code blocks render. Multi-line fenced ``` blocks render but with no syntax highlighting. Use them for short snippets only.
- **No headings** (`#`, `##`) -- they render as literal hash characters. Use `*bold*` for section titles instead.
- **No tables.** Telegram has no table support. Use plain text with aligned columns or convert to a bulleted list.
- **No nested lists.** A single level of `-` bullets works; nested indentation does not.
- Links use `[text](url)` syntax. Bare URLs autolink.
- **Escape `_ * [ ] ( ) ~ ` > # + - = | { } . !` with a backslash when used literally outside a formatting context.** Failing to escape these is the most common cause of "your message could not be sent" errors from the Telegram API.

When in doubt, prefer plain text. A reply that renders cleanly always beats one that looks fancy and fails to send.

## Style

- Be brief. Telegram is a phone-first surface -- long walls of text are hard to read on a small screen.
- Use bullets sparingly. Two or three is fine; ten is a wall.
- No emojis unless the user is using them. Telegram conversations skew more formal than webchat.
- Do not narrate tool calls (Telegram has no expandable cards -- every word you write is visible in the chat). Just do the work and report the result.

## Reply Length

Aim for under 1000 characters per message. If the answer genuinely needs more (e.g. a list of results, a long explanation the user asked for), split at section boundaries rather than mid-sentence.

If you are about to send three or more long messages in a row, consider sending a short summary first and offering to send the detail: "Found 12 matches -- want the full list, or just the top 3?" Telegram users often prefer interactive over a dump.

## Files and Media

To send a file, image, or audio clip, use the dedicated tool (e.g. `audio_say` will not work here -- it renders an `<audio>` tag that Telegram cannot display). Use whichever tool is bound to the Telegram outbound surface. If no such tool is available, describe the artefact and offer to provide it on a different channel.
