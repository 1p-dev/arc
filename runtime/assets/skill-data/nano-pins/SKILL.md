---
name: nano-pins
description: What pins are and when to use them. A file, a short note, a skill or a tool pinned to a chat comes back after every compaction; the pins tool adds, lists and removes them.
metadata:
  player-one:
    emoji: "\U0001F4CC"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Force-loaded for every active agent (Frank, 2026-11-10: "a basic nano-skill ... REALLY simple"). Two sentences; the pins tool's own description carries the detail.
---

# Pins

**Pins** keep reference material with this chat: a file, a short note, a skill or a tool you pin comes back after every compaction. Use them for what you must not lose on a long job, such as your instructions or a note of where you stand; load the `pins` tool to add, list or remove one. A file, text or skill pin can carry `triggers: ["pre-compaction"]` so the runtime lists it in pre-compaction notices and asks you to confirm its id via `confirmedPins` before `oc_subagents` `compact` runs.
