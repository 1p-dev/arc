---
created: 2026-05-11
updated: 2026-05-11
---
# `tools_promote`

This tool was superseded by [`tools_load`](tools-load.md) on 2026-05-11. Keep this card only as historical context for older notes.

`tools_promote` attached additional tool schemas to the current session. Because API tool schemas are fixed at turn start, promoted tools were not callable until the next turn.

## Auto-Bump

After a successful promotion, the runtime schedules a synthetic continuation user message:

```text
[[oc:tools-loaded]] {...}
```

The next turn starts automatically with the new schemas attached, so the operator does not have to type "continue". The UI renders the marker as `ToolsLoadedCard`, and the tool description tells the agent to treat the marker as internal continuation rather than a user request.

## Batching

Parallel `tools_promote` calls in one assistant turn are coalesced into a single bump. The tool description should tell agents to promote all required tools or toolsets in parallel in one turn.

There is a hard cap of five bumps per session, stored in process memory by session key.

## Implementation Notes

The replacement `tools_load` must capture `sessionKey` at registration time and pass `api.runtime.subagent.run` into the tool factory. Execute context alone is not reliable for plugin tools.

## History

- 2026-05-11: Auto-bump, batching, UI card, bump cap, and registration-context fix shipped.
- 2026-05-11: Superseded by `tools_load`.
