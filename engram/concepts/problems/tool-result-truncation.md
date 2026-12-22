---
created: 2026-05-21
updated: 2026-05-21
---
# Tool Result Truncation

Agents must not treat a successful tool call as proof that the whole result was visible.

## Gotcha

The platform can truncate large tool results before they reach the model. The observed cap was `TOOL_RESULT_MAX_CHARS = 8000`, which silently cut off large skill bodies, file reads, and generated artifacts.

This matters most when an agent claims exhaustive review. A truncated result can make the model believe it inspected a whole skill, flow, or build artifact when it only saw the beginning.

## Rules

- Read large files and skill bodies in bounded chunks.
- Keep an explicit coverage ledger for required files, sections, and tests.
- Make "max-strict" coverage finite and auditable; do not ask the model to prove infinity.
- Treat missing tail sections as unknown, not clean.
- For compile work, require smoke execution and state assertions before build acceptance.

## Related

- [[flowdown-compiler-hardening]]
- [[flowdown-compile-stage-skills]]
