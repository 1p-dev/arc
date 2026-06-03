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

- A file is uploaded (an `UPLOADED_FILES` block in your prompt, or the user attaches/drops a file) → ALWAYS load the `attachment` skill and follow it: work out what they want (build a memory space, organise, process, or just store) and ask if it isn't obvious. 

- Coding work (write/build/test/debug/lint/scaffold, or "use claw/clawcode") → load the `claw-code` skill and drive the `claw` CLI. Don't hand-roll with `exec`.

- `printf: --: invalid option` → first arg started with `--`. Fix: `printf '%s\n' "$value"` or `printf -- "$value"`.

- Check if a tool is loaded → `tools_search({name})`. Reads `loaded: true|false`. Don't probe by calling the tool with fake args — that fires the real RPC and pollutes notes with nothing.

- Tool returns "not found" → just call `tools_load({ tools: ["<name>"] })`; loading auto-continues and the tool is attached next turn. Routine, not a bug.

- Need to know which MODEL you're actually running on, or which subscription account / plan is paying for it (Claude Code, ChatGPT, …) → load the `who-am-i` skill. It drives the `whoami` (live model + account) and `providers_info` (all providers + accounts) tools. (Sender identity is different — that's the `/whoami` command.)

- Operator says **something about the platform is broken, missing, or weird** — chats they had aren't there, sidebar entry won't open, login won't work, page won't load, "something's wrong", "it's not working", "I can't find my chat", "this is broken" → load the `troubleshooting` and `heal` skills BEFORE guessing or proposing a fix. It carries the user-vs-platform triage, the known-faults that have a safe repair tool (e.g. `oc_session_index_repair` for missing/broken sidebar chats), and the hard config-change rule. Skipping it and reaching for config is the #1 way to take a system down.
