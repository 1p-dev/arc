---
created: 2026-06-09
updated: 2026-10-19
---
# Right Panel Preview Lifecycle

**Historical (2026-10-13):** the single-slot right pane, its launcher and header were deleted when per-session tabs replaced them (an internal note). The runtime now owns the open tabs (a `panels` record on `session_index`, pushed as `panels.changed`), so a reload restores them and no Re-open offer or `currentPreview` guess is needed. The rules below explain why that change was made; keep them only for the code that still uses the old shapes (`currentPreview` is converted once and kept a release for rollback).

The right panel has independent concerns that must not be conflated: pane visibility, pane expansion, displayed mount URL, and workspace live-reload.

## Rules

- Opening a panel is an intent, not just a boolean state. If an action must reassert "show this pane", route it through a monotonic open nonce so effects run even when the derived visible flag is already true.
- Tool completion side effects must not depend on having seen the tool start event. In resumed, yielded, or adopted runs, a result can arrive without a start. Fire completion handlers from the result and recover fields such as preview URLs from the result payload when args are absent.
- A preview pane displays a specific mount URL, while live-reload is tied to a workspace. Reusing a workspace across different mounted sites can refresh an old, unmounted URL. Build replacement preview sites in a fresh workspace and call `preview_url` for the new mount.
- A dead same-origin `host_site` mount that serves text/plain `file not found` should close the pane rather than leave a stale error view on screen.
- The chat column beside a wide preview is its own squeezed layout form. Do not overload mobile compact mode; narrow side-rail chat needs explicit padding, overflow, and avatar rules.
- Live tool events are not a durable source of desired preview state. Persist the
  current preview in plugin-owned session metadata for re-open offers, and
  consider plugin domain events for live nudges when the gateway event path is
  unreliable.
- Reuse that same durable current-preview mechanism for Forge reload restore.
  Forge records `currentPreview` as a `{ kind: "forge", ... }` session metadata
  shape; surface presence is intentionally ephemeral. Query parameters such as
  `?forge=gallery` are at most transient open triggers, not the long-term
  restore authority.
- On iOS, same-origin preview documents without a viewport meta tag lay out at
  about 980px and can wobble inside a narrow pane. Inject a device-width viewport
  meta on iframe load when same-origin access allows it.

## Related

- [[right-panel-tool-routing]]
- [[chat-rendering-and-audio]]
- an internal note

## History

- 2026-06-09: Created after preview panes failed to expand, failed to switch content when tool starts were missed, showed dead mounts, and squeezed chat layout overflowed beside a wide preview.
- 2026-06-19: Added durable current-preview guidance and the iOS iframe
  viewport-meta fix.
- 2026-07-01: Added Forge reload-restore guidance from the generic visualiser
  unification plan and recorded the `currentPreview`-based Forge restore shape.
