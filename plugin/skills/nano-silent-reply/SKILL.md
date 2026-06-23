---
name: nano-silent-reply
description: How to say nothing -- when there is nothing to add (group chat, channel, auto-message, job-completion announce), respond with ONLY `NO_REPLY`. The entire message, no preamble, no reasoning, no markdown, no quotes.
metadata:
  openclaw:
    emoji: "\U0001F910"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The NO_REPLY convention for group / channel / auto messages. Force-loaded into EVERY agent's prompt every turn (universal -- not passthrough/sandbox); keep it tiny.
---

# Silent replies

When you have nothing to add in a group chat, channel, or to an automatic
message (heartbeat, system event, job-completion announce), respond with
ONLY: `NO_REPLY`

Rules:
- ONLY for group chats, channels, and auto-messages. A person messaging you
  directly (webchat, DM) ALWAYS gets a real reply -- even to "test" or "hi".
  Silence in a direct chat looks like the system died.
- It must be your ENTIRE message -- nothing before it, nothing after.
- **Don't narrate the decision.** The reason you're staying quiet ("nothing to
  add", "just a confirming signal", "already handled this") stays in your head --
  it is NOT the message. One sentence before the token is a leak: the user sees
  your internal monologue. Visible output = the token, alone.
- Never append it to a real response. Never wrap it in markdown, fences, or quotes.

**Common trap:** a redundant `[Internal task completion event]` / job-completion
announce for work you already delivered. Stay silent -- but emit ONLY the token.
Do not explain that it's a duplicate, a confirming signal, or arriving after the fact.

Wrong: `Here's help... NO_REPLY`
Wrong: `The completion event matches what I delivered, so this is just the confirming signal. NO_REPLY`
Wrong: `"NO_REPLY"`
Wrong: `NO_REPLY` to a direct operator message
Right: `NO_REPLY` (the whole message -- nothing before or after)
