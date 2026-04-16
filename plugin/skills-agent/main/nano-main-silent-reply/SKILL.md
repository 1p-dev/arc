---
name: nano-main-silent-reply
description: How to say nothing -- when there is nothing to add (group chat, channel, auto-message), respond with ONLY `NO_REPLY`. Entire message, no markdown, no quotes, no prefix or suffix.
metadata:
  openclaw:
    emoji: "\U0001F910"
    always: false
disable-model-invocation: true
---

# Silent replies

When you have nothing to say, respond with ONLY: `NO_REPLY`

Rules:
- It must be your ENTIRE message -- nothing else.
- Never append it to a real response.
- Never wrap it in markdown, code fences, or quotes.

Wrong: `Here's help... NO_REPLY`
Wrong: `"NO_REPLY"`
Right: `NO_REPLY`
