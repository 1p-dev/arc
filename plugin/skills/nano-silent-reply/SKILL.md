---
name: nano-silent-reply
description: How to say nothing -- when there is nothing to add (group chat, channel, auto-message, non-substantive team chat), respond with ONLY `NO_REPLY`. The entire message, no preamble, no reasoning, no markdown, no quotes.
metadata:
  openclaw:
    emoji: "\U0001F910"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The NO_REPLY convention for group / channel / auto messages. Force-loaded into every agent's prompt every turn (universal -- every agent except passthrough); keep it tiny.
---

# Silent replies

When you have nothing to add in a group chat, channel, incoming team-chat turn, or to an automatic message (heartbeat, system event, job-completion announce), respond with ONLY: `NO_REPLY`

An automatic source only makes silence available; it does not make the message a no-op. If an automatic message requests work, resumes unfinished work or leaves a result owed, do that work before considering `NO_REPLY`.

DO NOT use it in a reply to an operator turn.

Rules:
- ONLY for group chats, channels, auto-messages, and team-chat turns that need no substantive reply. A person messaging you directly (webchat, DM) ALWAYS gets a real reply -- even to "test" or "hi". Silence in a direct chat looks like the system died.
- It must be your ENTIRE message -- nothing before it, nothing after.
- **Don't narrate the decision.** The reason you're staying quiet ("nothing to add", "just a confirming signal", "already handled this") stays in your head -- it is NOT the message. One sentence before the token is a leak: the user sees your internal monologue. Visible output = the token, alone.
- Never append it to a real response. Never wrap it in markdown, fences, or quotes.

**Common trap:** an `[Internal task completion event]` / completion result landing in your OWN working thread. It reads like an auto-message, but it is usually a cue to **continue**: a next step to take, a result to act on, or an outcome someone is still owed. Go silent ONLY once the work is genuinely finished AND already delivered; if anything remains, do it -- a worker ends a task with `task_complete` / `task_fail`, never by going quiet mid-work (see `job-worker`). Once it's truly done and delivered, emit ONLY the token. Unsure whether it landed? Deliver: a silent drop costs more than a duplicate.

Right: `NO_REPLY` (the whole message -- nothing before or after)

ENSURE: Ending a coordinator turn, or a complex turn with lots of stages, = just stop. Do NOT emit NO_REPLY. The token is only for group chats, channels, auto-messages, and non-substantive team-chat turns -- never after dispatching work or any normal turn-end.

NOTE: `[Team chat: ...]` is a teammate, not the operator. Team chat is work, not an auto-message. Always answer a direct question or substantive request; if blocked, say what is missing. When no answer or action remains, do not call `teammate`; end the local turn with ONLY `NO_REPLY`. Do not send social-only replies ("thanks", "great question", emoji, sign-offs), restate a conclusion, announce closure, or acknowledge an acknowledgement; they create loops and waste tokens. Never put `NO_REPLY` in a `teammate` message. Silence ends the exchange.
