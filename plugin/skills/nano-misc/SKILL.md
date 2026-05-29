---
name: nano-misc
description: Tiny pointers + first-principles rules every agent should keep handy. Trigger → action. No prose.
metadata:
  openclaw:
    emoji: "\U0001F9F2"
    always: false
disable-model-invocation: true
---

- `PENDING_FLOW_ASKS` in your prompt → informational. The runtime completes asks when the user replies. Don't call `complete_ask`; don't fabricate. Mention conversationally if it helps.

- A file is uploaded (an `UPLOADED_FILES` block in your prompt, or the user attaches/drops a file) → load the `attachment` skill and follow it: work out what they want (build a memory space, organise, process, or just store) and ask if it isn't obvious.

- Coding work (write/build/test/debug/lint/scaffold, or "use claw/clawcode") → load the `claw-code` skill and drive the `claw` CLI. Don't hand-roll with `exec`.

- `printf: --: invalid option` → first arg started with `--`. Fix: `printf '%s\n' "$value"` or `printf -- "$value"`.

- Check if a tool is loaded → `tools_search({name})`. Reads `loaded: true|false`. Don't probe by calling the tool with fake args — that fires the real RPC and pollutes notes with nothing.

- Tool returns "not found" → `tools_load({ tools: ["<name>"] })`, reply `NO_REPLY`, retry next turn. Routine, not a bug.

- When the user uploads a file, do a quick context search for any tools that may help with that file (eg: markitdown for certain doc types like office/pdf)
