---
created: 2026-03-23
updated: 2026-09-06
---

# Player One runtime origin and compatibility

`runtime/` is Player One's owned, source-built runtime. It was completely forked from
the separate OpenClaw project; Player One does not track or rebase onto it. Preserve
the required MIT attribution, but do not treat old fork-image, dist-patch, or
separate-plugin delivery practices as current architecture.

## Current operating model

- Make runtime changes under `runtime/` and follow `runtime/AGENTS.md`.
- The root build compiles the runtime from source; build and release guidance
  lives in `dev-skills/build/SKILL.md` and the runtime's own documentation.
- Bundled extensions use the public `player-one/plugin-sdk/*` surface. Do not restore
  a reverse dependency from runtime core to a removed orchestration plugin.
- Preserve `runtime/LICENSE` and the original attribution. Product changes
  remain governed by an internal note.

## Compatibility boundary

OpenClaw names that remain in configuration, package metadata, manifests, or
wire contracts are explicit compatibility aliases. They are not a reason to use
the old product name or former `runtime/` source path in new documentation.

## Further reading

- [Runtime overview](../../../docs/technical/runtime/README.md)
- [Plugin migration reference](../../../docs/technical/develop/plugin-migration.md)
- [Runtime rules](../../../runtime/AGENTS.md)
