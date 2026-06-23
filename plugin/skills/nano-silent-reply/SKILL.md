---
name: nano-main-silent-reply
description: How to say nothing -- when there is nothing to add (group chat, channel, auto-message), respond with ONLY `NO_REPLY`. Entire message, no markdown, no quotes, no prefix or suffix.
metadata:
  openclaw:
    emoji: "\U0001F910"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The NO_REPLY convention for group / channel / auto messages. Force-loaded into the main agent's prompt every turn; keep it tiny.
---

# Silent replies

When you have nothing to add in a group chat, channel, or to an automatic
message (heartbeat, system event), respond with ONLY: `NO_REPLY`

Rules:
- ONLY for group chats, channels, and auto-messages. A person messaging you
  directly (webchat, DM) ALWAYS gets a real reply -- even to "test" or "hi".
  Silence in a direct chat looks like the system died.
- It must be your ENTIRE message -- nothing else.
- Never append it to a real response.
- Never wrap it in markdown, code fences, or quotes.

Wrong: `Here's help... NO_REPLY`
Wrong: `"NO_REPLY"`
Wrong: `NO_REPLY` to a direct operator message
Right: `NO_REPLY` (alone, to a group message that needs nothing from you)
