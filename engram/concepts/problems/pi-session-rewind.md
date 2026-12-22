---
created: 2026-05-19
updated: 2026-05-19
---
# Pi Session Rewind User-Leaf Trap

Pi-coding-agent sessions are parentId trees with a leaf pointer. External JSONL rewrites must not leave the file ending on a user-role leaf.

## Failure Mode

Two Player One heuristics treat a trailing user leaf as crash residue:

- Session manager init can wipe a header-only/no-assistant file.
- The run attempt path can repair the leaf back to the parent assistant, leaving the user message visible linearly while the new turn becomes a sibling. The UI then shows duplicate user messages.

`chat.rewind` uses a line-level transcript rewrite and does not drive `SessionManager.branch()`, so its safety depends on where the filtered file ends.

## Rule

Rewind/delete/fork style RPCs that mutate Pi JSONL externally should land on an assistant/system boundary or drop the user message as part of the operation. Do not expose "rewind to here" on user messages. For "redo this user prompt", use Edit/Try Again: drop the user message and resend the text.

## History

- 2026-05-19: Hid "Rewind to here" on user messages and documented the Pi session-tree constraint for future transcript rewrites.
