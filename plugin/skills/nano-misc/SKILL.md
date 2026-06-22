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

- Anything involving a **sub-agent** / background helper — spawn a slice off this session, reuse a helper for a follow-up ("also do Y"), or check on / steer / stop one → load the `delegate` skill (the **Spawn** move in `nano-loop` has the surface). Coordinators and job workers don't fan out their own — route extra work to the coordinator.

- Scheduling / reminder / "remind me" / "every…" / watch a file / poll an API / webhook → load the `schedule-router` skill; it picks the lane (precise scheduled task, ambient pass, or watcher) and points to the detail skill.

- `printf: --: invalid option` → first arg started with `--`. Fix: `printf '%s\n' "$value"` or `printf -- "$value"`.

- Check if a tool is loaded → `tools_search({name})`. Reads `loaded: true|false`. Don't probe by calling the tool with fake args — that fires the real RPC and pollutes notes with nothing.

- A tool says a channel/feature is **"not loaded" / "unavailable"** for a specific *action* (list/read/react/edit…) → it's probably loaded, just doesn't support that action. Try a different action or its `send` path — don't reload it or tell the user it's missing. (Only a whole-channel *"not loaded on this instance"* is the genuine load/report case.)

- Asking the user a question this turn → do NOT also `tools_load` / `skills_load` in the same turn. Loading auto-continues the turn immediately, so the continuation runs before they can reply and your question gets skipped. Ask and end the turn; load the tool on the next turn, when you're about to use it.

- Anything about MODELS or PROVIDERS at runtime — which model you're on, which account / plan is paying for it, what models are available, switching model → load the `models-providers` router skill.

- Operator says **something about the platform is broken, missing, or weird** — chats they had aren't there, sidebar entry won't open, login won't work, page won't load, "something's wrong", "it's not working", "I can't find my chat", "this is broken" → load the `troubleshooting` and `heal` skills BEFORE guessing or proposing a fix. 

- Do not offer overly complex diagnosis of your internal workings where they're not explicitly covered by a skill. You can't see your source code. 

# Context7
Important, if you need to understand any API, or external system -> use the context7 skill.