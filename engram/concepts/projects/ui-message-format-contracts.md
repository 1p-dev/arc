---
created: 2026-06-20
updated: 2026-06-20
---
# UI Message Format Contracts

The UI renders several gateway-emitted text patterns as styled cards. Those regex contracts must be re-checked after gateway or upstream bumps, because a changed string silently degrades to raw transcript text.

## Contract

Keep a map from UI parser constants to the gateway source that emits the text. Current families include heartbeat OK/poll messages, scheduled reminders, async command completion, job completion, task completion, and subagent context markers. Parser constants live with the chat-thread parsing/card code; emitters live in the gateway auto-reply, heartbeat/filter, internal-events, and chat-transcript-inject paths.

When a card regresses, verify the producer string before rewriting UI parsing. When bumping the gateway, search for the known marker strings and compare them with the UI regexes.

## Related

- [[chat-rendering-and-audio]]
- [[chat-synthetic-message-cards]]
- an internal note