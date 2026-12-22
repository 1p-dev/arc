---
created: 2026-05-20
updated: 2026-05-20
---
# Flow Entry Points

Flows can expose callable app-style entry points with declared argument shapes.

## Shape

An entry point names a flow, declares its argument schema, and lets callers start the flow without knowing its internal trigger/run mechanics. This turns accepted flows into callable capabilities rather than only background automations.

## Pattern

Keep the entry point separate from the flow implementation:

- The entry point owns caller-facing names and argument shape.
- The flow artifact owns runtime behaviour.
- The build/acceptance path records enough metadata for the UI and agent tools to discover callable flows.

## History

- 2026-05-20: Flow Entry Points shipped end-to-end enough that flows can be treated as callable apps with declared argument shapes. Additional UI and discovery polish remained deferred.
