---
created: 2026-05-16
updated: 2026-06-29
---
# Skills Runtime Injection

Skills are runtime context that can be injected by the gateway, not just files the agent is expected to discover and load manually.

## Patterns

- Capability skills need three wiring points: catalogue/definition, prompt or tool routing, and the runtime injection or load path.
- For flow runtime skills, bodies are prepended server-side. Agents should not be asked to call `skills_load` to obtain required runtime instructions.
- Channel guidance moved from workspace files to auto-force-loaded channel skills. Per-session injection is the right granularity; per-message injection repeats too much and workspace files are too easy to miss.
- `nano-misc` style pointers should be load-on-trigger when the full body is rarely needed.
- Skill-loading reminders belong at the point of temptation, such as a tool result or router branch, not only in an entry skill the model may no longer attend to.
- Skill resolution for prompt injection and runtime loads should check an
  agent's workspace skills before shared locations when the skill can carry
  per-agent learned notes. Forge pack skills rely on this for isolated
  `NOTES.md`.
- Force-loaded/preloaded skill bodies do not include `NOTES.md`. If a spawned
  agent needs a skill's self-heal notes without calling `skills_load`, inject
  those notes explicitly through the same resolver path `skills_load` uses.

## Kernel Minimalism

The force-loaded kernel must stay small. Every always-loaded tool schema and skill body taxes every turn and harms prompt-prefix cache reuse. Put uncommon tools behind `tools_load` and uncommon skills behind trigger pointers unless they are required for almost every session.

## History

- 2026-05-16: Added in-chat skill wiring pattern, external creator prompt-skill router pattern, first-class Flowdown skills, and point-of-use skill-load reminders.
- 2026-05-17: Replaced workspace channel files with auto-force-loaded channel skills.
- 2026-05-18: Made flow-runtime skill bodies server-side injections and moved `nano-misc` to load-on-trigger pointers.
- 2026-05-19: Reduced force-loaded kernels and moved `save_memory` back to load-on-demand for non-sandboxed agents.
- 2026-06-29: Added workspace-first skill resolution and the preload-vs-NOTES
  distinction from the Engram sleep/Forge skill work.
