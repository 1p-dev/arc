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

- Tool returns "not found" → call `tools_load({ tools: ["<name>"] })` ONCE; it attaches next turn. BUT if loading replies `unavailable_for_agent`, the tool is not in your role's policy and loading won't help — don't retry; achieve the goal another way (or, only if you're the operator agent and truly need it, widen your own policy). Trust the result over this rule.

- Anything about MODELS or PROVIDERS at runtime — which model you're on, which account / plan is paying for it, what models are available, switching model → load the `models-providers` router skill.

- Operator says **something about the platform is broken, missing, or weird** — chats they had aren't there, sidebar entry won't open, login won't work, page won't load, "something's wrong", "it's not working", "I can't find my chat", "this is broken" → load the `troubleshooting` and `heal` skills BEFORE guessing or proposing a fix. It carries the user-vs-platform triage, the known-faults that have a safe repair tool (e.g. `oc_session_index_repair` for missing/broken sidebar chats), and the hard config-change rule. Skipping it and reaching for config is the #1 way to take a system down.
- A path, program, skill, or call mentioning "openclaw" seems missing → the harness was forked and renamed: check for an "easyclaw" or "easy"-named equivalent first (e.g. repo dir `easyclaw/`, Easy-branded tools/skills) before concluding it's gone. On-disk paths keep the old name (`~/.openclaw`, `openclaw.json`, `OPENCLAW_*` env vars).
