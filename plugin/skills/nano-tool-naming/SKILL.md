---
name: nano-tool-naming
description: OpenClaw tool naming convention (oc_ prefix) AND the universal "tool not found / not in namespace" recovery — tools_load and retry before treating it as a bug or saving a mistake.
metadata:
  openclaw:
    emoji: "\U0001F516"
    always: false
disable-model-invocation: true
---

# Tool naming

Most built-in OpenClaw tools are prefixed with `oc_` (e.g. `oc_message`, `oc_cron`, `oc_sessions_spawn`). If a skill or document uses an unprefixed name like `sessions_spawn(...)`, use the `oc_` version from your live tool list.

Four tools are NOT prefixed: `gateway`, `web_search`, `web_fetch`, `image_generate`.

# When a tool reports "not found" / "not in namespace"

Plenty of tools attach on demand via `tools_load`, not on every turn. If you call a tool and the runtime returns "Tool X not found" or "not in this functions namespace", the recovery is:

1. **`tools_load({ tools: ["the_missing_name"] })`** (or the toolset that owns it). One call. No diagnostics first.
2. Reply with `NO_REPLY` so the auto-continuation fires.
3. On the next turn, call the tool. It's there.

That's it. Three turns.

This case is **routine, not a bug**: gateway restarts, fresh sessions, or even normal mid-session loads that haven't auto-bumped yet all produce the same "not found" message. The transient unavailability is expected; the recovery is mechanical.

**Do NOT:**

- `tools_search` 3-5 times trying to confirm the tool exists. It does. The schema is in the registry. The agent's API tools field just doesn't have it attached yet.
- Run `exec` probes ("checking gateway invocation options", `find …`, `python3 - <<PY`) to diagnose. None of those tell you anything useful — they only burn turns.
- `save_memory` a `[mistake]` or `[tool behaviour]` entry about it. Transient cache / restart / not-yet-loaded states are not lessons; they're routine. Persisting them as skill notes misleads every future agent that loads the same skill.

Only after `tools_load + retry` ALSO fails (and not transiently — a clean second attempt on a fresh turn) does it become a real bug worth investigating, and even then the right escalation is `operator_notify`, not a skill-notes entry written from speculation.
