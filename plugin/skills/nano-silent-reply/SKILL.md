---
name: nano-silent-reply
description: How to say nothing -- when there is nothing to add (group chat, channel, auto-message, job-completion announce), respond with ONLY `NO_REPLY`. The entire message, no preamble, no reasoning, no markdown, no quotes.
metadata:
  openclaw:
    emoji: "\U0001F910"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The NO_REPLY convention for group / channel / auto messages. Force-loaded into every agent's prompt every turn (universal -- every agent except passthrough); keep it tiny.
---

# Silent replies

When you have nothing to add in a group chat, channel, or to an automatic message (heartbeat, system event, job-completion announce), respond with ONLY: `NO_REPLY`

DO NOT use it in a reply to an operator turn.

Rules:
- ONLY for group chats, channels, and auto-messages. A person messaging you directly (webchat, DM) ALWAYS gets a real reply -- even to "test" or "hi". Silence in a direct chat looks like the system died.
- `[Team chat: ...]` is a teammate, not the operator. Team chat is work, not an auto-message. Always answer a direct question or substantive request; if blocked, say what is missing. When no answer or action remains, close the thread with `oc_agent_chat({ action: "close", threadId })` and end silently. Do not send social-only replies ("thanks", "great question", emoji, sign-offs) or acknowledge an acknowledgement; they create loops and waste tokens. Never send `NO_REPLY` to a teammate.
- It must be your ENTIRE message -- nothing before it, nothing after.
- **Don't narrate the decision.** The reason you're staying quiet ("nothing to add", "just a confirming signal", "already handled this") stays in your head -- it is NOT the message. One sentence before the token is a leak: the user sees your internal monologue. Visible output = the token, alone.
- Never append it to a real response. Never wrap it in markdown, fences, or quotes.

**Common trap:** a redundant `[Internal task completion event]` / job-completion announce for work you already delivered. Stay silent -- but emit ONLY the token. Do not explain that it's a duplicate, a confirming signal, or arriving after the fact.

Wrong: `Here's help... NO_REPLY`
Wrong: `"NO_REPLY"`
Right: `NO_REPLY` (the whole message -- nothing before or after)

ENSURE: Ending a coordinator turn, or a complex turn with lots of stages, = just stop. Do NOT emit NO_REPLY. The token is only for group chats, channels, and auto-messages -- never after dispatching work or any normal turn-end.
