---
created: 2026-05-29
updated: 2026-06-04
---
# Agent Entrypoints And Hooks

The runtime has multiple agent run entry points and prompt hooks. Fixes must land on the live path.

## Rules

- There are separate command implementations for different agent paths. Verify which file is live before patching.
- `before_prompt_build` orchestration paths differ for main and coordinator agents, and hooks can fire twice per turn.
- Suppression config must be threaded through every suppress-hook path; it is easy to fix one caller and leave another silently dropping config.
- Malformed `team.members` in any active job must not kill all skill force-loading. Prompt-build hooks should isolate bad job data.
- Subagent HTTP loopback and worker paths need explicit tests; a tool intent is not the same as the actual tool call.
- Public tools must be in at least one toolset or always-on group. Tool registration alone does not make a tool callable by agents.
- Compaction does not automatically fire normal LLM output hooks. If a feature needs compaction events, wire the compaction signal chain explicitly.
- Tool result reminders can close recurring skill-drift gaps when the same instruction is forgotten after a specific tool call.
- Component version data in the system prompt helps diagnose mixed deployed pieces; make it factual and cheap.
- Boot concurrency and Jiti warmup can dominate startup behaviour; profile boot paths before blaming agent logic.

## Related

- [[prompt-config-system]]
- [[coordinator-lifecycle]]

## History

- 2026-05-29: Created for multiple command implementations and `before_prompt_build` orchestration paths.
- 2026-06-01: Added public-tool toolset membership and tool-result reminder lessons.
- 2026-06-02: Added compaction hook coverage and auto-yield lessons.
- 2026-06-04: Added component-version prompt metadata and boot/Jiti profiling notes.
